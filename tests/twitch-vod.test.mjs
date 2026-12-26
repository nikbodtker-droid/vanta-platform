import test from 'node:test';
import assert from 'node:assert/strict';
import { canEndMonitoring, generateMatchVods } from '../supabase/functions/_shared/twitchVods.ts';
import {
  formatTwitchOffset,
  parseTwitchDuration,
  twitchVodTimestampUrl,
} from '../supabase/functions/_shared/twitch.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

const CONFIG = { clientId: 'test-client-id', clientSecret: 'test-client-secret' };
const MATCH_ID = 'aaaaaaa1-0000-4000-8000-000000000001';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
// 2026-12-24T12:00:00Z
const NOW = Date.parse('2026-12-24T12:00:00.000Z');

function baseMatch(overrides = {}) {
  return {
    id: MATCH_ID,
    status: 'completed',
    match_started_at: '2026-12-24T12:15:30.000Z',
    match_ended_at: '2026-12-24T12:50:00.000Z',
    player_a: P1,
    player_b: P2,
    p1_twitch_user_id: '1001',
    p2_twitch_user_id: '1002',
    p1_stream_id: 's1',
    p2_stream_id: 's2',
    p1_stream_started_at: '2026-12-24T10:00:00.000Z',
    p2_stream_started_at: '2026-12-24T10:00:00.000Z',
    p1_disconnected_at: null,
    p2_disconnected_at: '2026-12-24T12:30:00.000Z',
    p1_eventsub_id: 'es-1',
    p2_eventsub_id: 'es-2',
    ...overrides,
  };
}

function video(id, streamId, url, duration, extra = {}) {
  return {
    id,
    stream_id: streamId,
    user_id: '1001',
    url,
    title: 'Ranked grind',
    created_at: '2026-12-24T12:00:00.000Z',
    published_at: '2026-12-24T12:05:00.000Z',
    duration,
    type: 'archive',
    ...extra,
  };
}

function makeDeps(overrides = {}) {
  const calls = { list: [], video: [], deleted: [] };
  const deps = {
    config: CONFIG,
    now: () => NOW,
    listArchiveVideos: async (userId, cfg) => {
      calls.list.push({ userId, cfg });
      return [];
    },
    getTwitchVideoById: async (videoId, cfg) => {
      calls.video.push({ videoId, cfg });
      return null;
    },
    deleteEventSubSubscription: async (id, cfg) => {
      calls.deleted.push({ id, cfg });
      return true;
    },
    ...overrides,
  };
  return { deps, calls };
}

function makeFake(row) {
  return createFakeSupabase({
    tables: {
      matches: row ? [row] : [],
      profiles: [],
    },
  });
}

function matchPatch(fake) {
  return fake.calls.updates.find((call) => call.table === 'matches')?.patch ?? {};
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

test('formatTwitchOffset, parseTwitchDuration and twitchVodTimestampUrl', () => {
  assert.equal(formatTwitchOffset(0), '0h0m0s');
  assert.equal(formatTwitchOffset(45), '0h0m45s');
  assert.equal(formatTwitchOffset(3661), '1h1m1s');
  assert.equal(formatTwitchOffset(8130), '2h15m30s');
  assert.equal(formatTwitchOffset(8100), '2h15m0s');
  assert.equal(formatTwitchOffset(2 * 3600 + 15 * 60 + 30), '2h15m30s');
  assert.equal(formatTwitchOffset(-50), '0h0m0s');
  assert.equal(formatTwitchOffset(59.9), '0h0m59s');

  assert.equal(parseTwitchDuration('2h15m30s'), 8130);
  assert.equal(parseTwitchDuration('0h0m45s'), 45);
  assert.equal(parseTwitchDuration('1h0m0s'), 3600);
  assert.equal(parseTwitchDuration('1m5s'), 65);
  assert.equal(parseTwitchDuration('45s'), 45);
  assert.equal(parseTwitchDuration(' 2H15M30S '), 8130);
  assert.equal(parseTwitchDuration(null), 0);
  assert.equal(parseTwitchDuration(''), 0);
  assert.equal(parseTwitchDuration('not-a-duration'), 0);

  assert.equal(
    twitchVodTimestampUrl('https://www.twitch.tv/videos/219004812?filter=archives', 8130),
    'https://www.twitch.tv/videos/219004812?t=2h15m30s',
  );

  // Disconnect monitoring may end only when the match is over or on hold.
  assert.equal(canEndMonitoring({ status: 'completed', match_ended_at: null }), true);
  assert.equal(canEndMonitoring({ status: 'disputed', match_ended_at: null }), true);
  assert.equal(canEndMonitoring({ status: 'voided', match_ended_at: null }), true);
  assert.equal(canEndMonitoring({ status: 'live', match_ended_at: '2026-12-24T12:50:00.000Z' }), true);
  assert.equal(canEndMonitoring({ status: 'live', match_ended_at: null }), false);
  assert.equal(canEndMonitoring({ status: 'score_reported', match_ended_at: null }), false);
  assert.equal(canEndMonitoring({ status: 'ready_check', match_ended_at: null }), false);
});

/* ------------------------------------------------------------------ */
/* VOD jump-link generation                                            */
/* ------------------------------------------------------------------ */

test('generates start (30s buffer) and end jump links, matches VOD by stream_id and stores metadata', async () => {
  const fake = makeFake(baseMatch());
  const { deps, calls } = makeDeps({
    listArchiveVideos: async (userId, cfg) => {
      calls.list.push({ userId, cfg });
      if (userId === '1001') {
        return [
          video('999', 'other-stream', 'https://www.twitch.tv/videos/999', '4h0m0s'),
          video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s'),
        ];
      }
      return [video('222', 's2', 'https://www.twitch.tv/videos/222?filter=archives', '3h0m0s')];
    },
    getTwitchVideoById: async (videoId, cfg) => {
      calls.video.push({ videoId, cfg });
      if (videoId === '111') return video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s', { muted_segments: [{ offset: 600, duration: 30 }] });
      if (videoId === '222') return video('222', 's2', 'https://www.twitch.tv/videos/222?filter=archives', '3h0m0s', { muted_segments: [] });
      return null;
    },
  });

  const result = await generateMatchVods(fake, MATCH_ID, deps);

  assert.equal(result.ok, true);
  assert.equal(result.match_id, MATCH_ID);

  // P1: start = 2h15m30s - 30s buffer = 2h15m0s; end = match end 2h50m0s.
  assert.equal(result.p1.note, null);
  assert.equal(result.p1.start_timestamp, '2h15m0s');
  assert.equal(result.p1.end_timestamp, '2h50m0s');
  assert.equal(result.p1.start_url, 'https://www.twitch.tv/videos/111?t=2h15m0s');
  assert.equal(result.p1.end_url, 'https://www.twitch.tv/videos/111?t=2h50m0s');
  assert.equal(result.p1.vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(result.p1.vod_duration, '3h0m0s');
  assert.equal(result.p1.has_muted_audio, true);

  // P2: disconnect at 12:30:00 beats match end 12:50:00; query string is stripped from the jump URL.
  assert.equal(result.p2.note, null);
  assert.equal(result.p2.start_timestamp, '2h15m0s');
  assert.equal(result.p2.end_timestamp, '2h30m0s');
  assert.equal(result.p2.start_url, 'https://www.twitch.tv/videos/222?t=2h15m0s');
  assert.equal(result.p2.end_url, 'https://www.twitch.tv/videos/222?t=2h30m0s');
  assert.equal(result.p2.vod_url, 'https://www.twitch.tv/videos/222?filter=archives');
  assert.equal(result.p2.has_muted_audio, false);

  // Twitch calls use the injected config and matched video ids (never the unrelated VOD).
  assert.deepEqual(calls.list.map((c) => c.userId), ['1001', '1002']);
  assert.ok(calls.list.every((c) => c.cfg === CONFIG));
  assert.deepEqual(calls.video.map((c) => c.videoId), ['111', '222']);

  // EventSub subscriptions cleaned up after the match ended.
  assert.deepEqual(calls.deleted.map((c) => c.id), ['es-1', 'es-2']);

  const patch = matchPatch(fake);
  assert.equal(patch.p1_vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(patch.p1_vod_start_timestamp, '2h15m0s');
  assert.equal(patch.p1_vod_end_timestamp, '2h50m0s');
  assert.equal(patch.p1_vod_duration, '3h0m0s');
  assert.equal(patch.p1_has_muted_audio, true);
  assert.equal(patch.p2_vod_url, 'https://www.twitch.tv/videos/222?filter=archives');
  assert.equal(patch.p2_vod_start_timestamp, '2h15m0s');
  assert.equal(patch.p2_vod_end_timestamp, '2h30m0s');
  assert.equal(patch.p2_has_muted_audio, false);
  assert.equal(patch.p1_eventsub_id, null);
  assert.equal(patch.p2_eventsub_id, null);

  const saved = fake.tables.matches[0];
  assert.equal(saved.p1_vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(saved.p2_vod_end_timestamp, '2h30m0s');
  assert.equal(saved.p1_eventsub_id, null);
  assert.equal(saved.p2_eventsub_id, null);
});

test('30-second buffer never goes below 0h0m0s and missing match_started_at falls back to the stream start', async () => {
  const fake = makeFake(
    baseMatch({
      match_started_at: '2026-12-24T10:00:09.000Z',
      match_ended_at: '2026-12-24T10:01:00.000Z',
      p2_stream_id: null,
      p2_twitch_user_id: null,
    }),
  );
  const { deps } = makeDeps({
    listArchiveVideos: async (userId) =>
      userId === '1001' ? [video('111', 's1', 'https://www.twitch.tv/videos/111', '2h0m0s')] : [],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '2h0m0s', { muted_segments: [] }),
  });
  const result = await generateMatchVods(fake, MATCH_ID, deps);
  // 9 seconds of stream before match start, minus 30s buffer -> clamped to 0.
  assert.equal(result.p1.start_timestamp, '0h0m0s');
  assert.equal(result.p1.end_timestamp, '0h1m0s');
  assert.equal(result.p1.start_url, 'https://www.twitch.tv/videos/111?t=0h0m0s');
  assert.equal(result.p1.end_url, 'https://www.twitch.tv/videos/111?t=0h1m0s');

  const fake2 = makeFake(
    baseMatch({
      match_started_at: null,
      match_ended_at: '2026-12-24T10:05:00.000Z',
      p2_stream_id: null,
      p2_twitch_user_id: null,
    }),
  );
  const result2 = await generateMatchVods(fake2, MATCH_ID, deps);
  assert.equal(result2.p1.start_timestamp, '0h0m0s');
  assert.equal(result2.p1.end_timestamp, '0h5m0s');
});

test('end offset falls back to match_ended_at, then to now when no end or disconnect time exists', async () => {
  const make = (row) =>
    makeFake(
      baseMatch({
        p2_stream_id: null,
        p2_twitch_user_id: null,
        ...row,
      }),
    );
  const { deps } = makeDeps({
    now: () => Date.parse('2026-12-24T10:20:00.000Z'),
    listArchiveVideos: async () => [video('111', 's1', 'https://www.twitch.tv/videos/111', '2h0m0s')],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '2h0m0s', { muted_segments: [] }),
  });

  // Stream started 10:00:00, match started 10:00:00 -> start 0h0m0s; ended 10:40:00 -> 0h40m0s.
  const withEnd = await generateMatchVods(
    make({ match_started_at: '2026-12-24T10:00:00.000Z', match_ended_at: '2026-12-24T10:40:00.000Z', p1_disconnected_at: null }),
    MATCH_ID,
    deps,
  );
  assert.equal(withEnd.p1.end_timestamp, '0h40m0s');

  // No match end and no disconnect (held match): end falls back to the injected clock (10:20:00).
  const held = await generateMatchVods(
    make({ status: 'disputed', match_started_at: '2026-12-24T10:00:00.000Z', match_ended_at: null, p1_disconnected_at: null }),
    MATCH_ID,
    deps,
  );
  assert.equal(held.p1.end_timestamp, '0h20m0s');
  assert.equal(held.p1.end_url, 'https://www.twitch.tv/videos/111?t=0h20m0s');
});

test('offsets are clamped to the VOD duration', async () => {
  const fake = makeFake(
    baseMatch({
      match_started_at: '2026-12-24T10:30:00.000Z',
      match_ended_at: '2026-12-24T12:00:00.000Z',
      p2_stream_id: null,
      p2_twitch_user_id: null,
    }),
  );
  const { deps } = makeDeps({
    listArchiveVideos: async () => [video('111', 's1', 'https://www.twitch.tv/videos/111', '1h0m0s')],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '1h0m0s', { muted_segments: [] }),
  });
  const result = await generateMatchVods(fake, MATCH_ID, deps);
  // Start: 30m - 30s = 0h29m30s. End: 2h raw, clamped to the 1h VOD duration.
  assert.equal(result.p1.start_timestamp, '0h29m30s');
  assert.equal(result.p1.end_timestamp, '1h0m0s');
  assert.equal(result.p1.start_url, 'https://www.twitch.tv/videos/111?t=0h29m30s');
  assert.equal(result.p1.end_url, 'https://www.twitch.tv/videos/111?t=1h0m0s');

  const fake2 = makeFake(
    baseMatch({
      match_started_at: '2026-12-24T12:00:00.000Z',
      match_ended_at: '2026-12-24T12:10:00.000Z',
      p2_stream_id: null,
      p2_twitch_user_id: null,
    }),
  );
  const startBeyond = await generateMatchVods(fake2, MATCH_ID, deps);
  // Both start and end would be past the end of the VOD: both clamp to 1h0m0s.
  assert.equal(startBeyond.p1.start_timestamp, '1h0m0s');
  assert.equal(startBeyond.p1.end_timestamp, '1h0m0s');
});

test('VOD that is not published yet keeps existing links and only clears the cleaned EventSub ids', async () => {
  const fake = makeFake(
    baseMatch({
      p1_vod_url: 'https://www.twitch.tv/videos/old',
      p1_vod_start_timestamp: '0h1m0s',
      p1_vod_end_timestamp: '0h2m0s',
      p1_vod_duration: '0h5m0s',
      p1_has_muted_audio: false,
    }),
  );
  const { deps, calls } = makeDeps(); // archive lists are empty -> archive not published yet

  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.equal(result.p1.note, 'VOD_NOT_READY');
  assert.equal(result.p2.note, 'VOD_NOT_READY');
  assert.equal(result.p1.vod_url, null);

  const patch = matchPatch(fake);
  for (const key of Object.keys(patch)) {
    assert.ok(!key.includes('_vod_') && !key.includes('_has_muted_audio'), `patch must not touch ${key}`);
  }
  assert.deepEqual(patch, { p1_eventsub_id: null, p2_eventsub_id: null });

  const saved = fake.tables.matches[0];
  assert.equal(saved.p1_vod_url, 'https://www.twitch.tv/videos/old');
  assert.equal(saved.p1_vod_start_timestamp, '0h1m0s');
  assert.equal(saved.p1_vod_end_timestamp, '0h2m0s');
  assert.equal(saved.p1_vod_duration, '0h5m0s');
  assert.equal(saved.p1_has_muted_audio, false);
  assert.deepEqual(calls.deleted.map((c) => c.id), ['es-1', 'es-2']);
});

test('a Twitch archive lookup error keeps existing links while the other player still gets VODs', async () => {
  const fake = makeFake(
    baseMatch({
      p1_vod_url: 'https://www.twitch.tv/videos/old',
      p1_vod_start_timestamp: '0h1m0s',
      p1_vod_end_timestamp: '0h2m0s',
      p1_vod_duration: '0h5m0s',
      p1_has_muted_audio: true,
    }),
  );
  const { deps } = makeDeps({
    listArchiveVideos: async (userId) => {
      if (userId === '1001') throw new Error('twitch 503');
      return [video('222', 's2', 'https://www.twitch.tv/videos/222', '3h0m0s')];
    },
    getTwitchVideoById: async (id) => video(id, 's2', 'https://www.twitch.tv/videos/222', '3h0m0s', { muted_segments: [] }),
  });

  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.match(result.p1.note ?? '', /^TWITCH_LOOKUP_FAILED: twitch 503/);
  assert.equal(result.p2.note, null);

  const patch = matchPatch(fake);
  assert.ok(!Object.keys(patch).some((key) => key.startsWith('p1_vod') || key === 'p1_has_muted_audio'));
  const saved = fake.tables.matches[0];
  assert.equal(saved.p1_vod_url, 'https://www.twitch.tv/videos/old');
  assert.equal(saved.p1_vod_duration, '0h5m0s');
  assert.equal(saved.p2_vod_url, 'https://www.twitch.tv/videos/222');
  assert.equal(saved.p2_vod_start_timestamp, '2h15m0s');
  assert.equal(saved.p2_vod_end_timestamp, '2h30m0s');
});

test('missing stream start stores the VOD URL without timestamps; missing stream id needs no VOD', async () => {
  const fake = makeFake(
    baseMatch({
      p1_stream_started_at: null,
      p2_stream_id: null,
      p2_eventsub_id: null,
    }),
  );
  const { deps } = makeDeps({
    listArchiveVideos: async () => [video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s')],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '3h0m0s', { muted_segments: [{ offset: 0, duration: 5 }] }),
  });

  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.equal(result.p1.note, 'STREAM_START_UNKNOWN');
  assert.equal(result.p1.vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(result.p1.start_timestamp, null);
  assert.equal(result.p1.end_timestamp, null);
  assert.equal(result.p1.start_url, null);
  assert.equal(result.p1.end_url, null);
  assert.equal(result.p1.vod_duration, '3h0m0s');
  assert.equal(result.p1.has_muted_audio, true);
  assert.equal(result.p2.note, 'NO_STREAM_ID');
  assert.equal(result.p2.vod_url, null);

  const patch = matchPatch(fake);
  assert.equal(patch.p1_vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(patch.p1_vod_start_timestamp, null);
  assert.equal(patch.p1_vod_end_timestamp, null);
  assert.equal(patch.p2_vod_url, undefined);
});

test('a stream.offline subscription shared with another active match is kept until its last match ends', async () => {
  const matchA = baseMatch({
    id: MATCH_ID,
    p1_eventsub_id: 'es-shared',
    p2_eventsub_id: 'es-only-a',
    p2_stream_id: null,
    p2_twitch_user_id: null,
  });
  const matchB = baseMatch({
    id: 'aaaaaaa2-0000-4000-8000-000000000002',
    status: 'live',
    match_ended_at: null,
    p1_eventsub_id: 'es-shared',
    p2_eventsub_id: null,
  });
  const fake = createFakeSupabase({
    tables: { matches: [matchA, matchB], profiles: [] },
  });
  const { deps, calls } = makeDeps({
    listArchiveVideos: async () => [video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s')],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '3h0m0s', { muted_segments: [] }),
  });

  await generateMatchVods(fake, MATCH_ID, deps);
  // Match B is still live and holds es-shared: do not delete it on Twitch.
  assert.deepEqual(calls.deleted.map((c) => c.id), ['es-only-a']);
  const savedA = fake.tables.matches.find((row) => row.id === MATCH_ID);
  const savedB = fake.tables.matches.find((row) => row.id !== MATCH_ID);
  assert.equal(savedA.p1_eventsub_id, null, 'finished match drops its reference to the shared subscription');
  assert.equal(savedA.p2_eventsub_id, null, 'unshared subscription is deleted and cleared');
  assert.equal(savedB.p1_eventsub_id, 'es-shared', 'active match keeps monitoring');

  // Once match B also ends, the shared subscription is no longer referenced by an active match.
  const holder = fake.calls.selects.filter((call) => call.table === 'matches' && call.filters.some((f) => f.type === 'or'));
  assert.ok(holder.length >= 2, 'shared-subscription holder lookup ran for both sides');
  const holderFilters = holder[0].filters;
  assert.ok(holderFilters.some((f) => f.type === 'neq' && f.col === 'id' && f.val === MATCH_ID));
  assert.ok(holderFilters.some((f) => f.type === 'is' && f.col === 'match_ended_at' && f.val === null));
  assert.ok(holderFilters.some((f) => f.type === 'or' && f.expr === 'p1_eventsub_id.eq.es-shared,p2_eventsub_id.eq.es-shared'));
});

test('EventSub subscriptions are not removed while the match is still active', async () => {
  const fake = makeFake(baseMatch({ status: 'live', match_ended_at: null }));
  const { deps, calls } = makeDeps({
    listArchiveVideos: async () => [video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s')],
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '3h0m0s', { muted_segments: [] }),
  });

  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.deleted, []);
  const patch = matchPatch(fake);
  assert.ok(!('p1_eventsub_id' in patch));
  assert.ok(!('p2_eventsub_id' in patch));
  assert.equal(fake.tables.matches[0].p1_eventsub_id, 'es-1');
  assert.equal(fake.tables.matches[0].p2_eventsub_id, 'es-2');
});

test('a failed EventSub delete keeps that subscription id; other cleanup and VODs still continue', async () => {
  const fake = makeFake(baseMatch());
  const { deps } = makeDeps({
    listArchiveVideos: async (userId) =>
      userId === '1001'
        ? [video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s')]
        : [video('222', 's2', 'https://www.twitch.tv/videos/222', '3h0m0s')],
    getTwitchVideoById: async (id) =>
      video(id, id === '111' ? 's1' : 's2', `https://www.twitch.tv/videos/${id}`, '3h0m0s', { muted_segments: [] }),
    deleteEventSubSubscription: async (id) => {
      if (id === 'es-1') throw new Error('eventsub_delete_failed: 500');
      return true;
    },
  });

  await generateMatchVods(fake, MATCH_ID, deps);
  const patch = matchPatch(fake);
  assert.ok(!('p1_eventsub_id' in patch), 'es-1 stays stored when deletion fails');
  assert.equal(patch.p2_eventsub_id, null);
  const saved = fake.tables.matches[0];
  assert.equal(saved.p1_eventsub_id, 'es-1');
  assert.equal(saved.p2_eventsub_id, null);
  assert.equal(saved.p1_vod_url, 'https://www.twitch.tv/videos/111');
  assert.equal(saved.p2_vod_url, 'https://www.twitch.tv/videos/222');
});

test('no linked Twitch account needs no lookup and existing columns are untouched', async () => {
  const fake = makeFake(
    baseMatch({
      p1_twitch_user_id: null,
      p2_stream_id: null,
      p1_eventsub_id: null,
      p2_eventsub_id: null,
      p2_vod_url: 'https://www.twitch.tv/videos/keep',
    }),
  );
  const { deps, calls } = makeDeps();
  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.equal(result.p1.note, 'NO_TWITCH_ACCOUNT');
  assert.equal(result.p2.note, 'NO_STREAM_ID');
  assert.deepEqual(calls.list, []);
  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.tables.matches[0].p2_vod_url, 'https://www.twitch.tv/videos/keep');
});

test('uses the profile twitch_user_id when the match row has no snapshot id', async () => {
  const fake = createFakeSupabase({
    tables: {
      matches: [baseMatch({ p1_twitch_user_id: null, p2_stream_id: null, p1_eventsub_id: null, p2_eventsub_id: null })],
      profiles: [{ id: P1, twitch_user_id: '7777' }],
    },
  });
  const { deps, calls } = makeDeps({
    listArchiveVideos: async (userId) => {
      calls.list.push({ userId });
      return userId === '7777' ? [video('111', 's1', 'https://www.twitch.tv/videos/111', '3h0m0s')] : [];
    },
    getTwitchVideoById: async (id) => video(id, 's1', 'https://www.twitch.tv/videos/111', '3h0m0s', { muted_segments: [] }),
  });
  const result = await generateMatchVods(fake, MATCH_ID, deps);
  assert.deepEqual(calls.list.map((c) => c.userId), ['7777']);
  assert.equal(result.p1.note, null);
  assert.equal(result.p1.vod_url, 'https://www.twitch.tv/videos/111');
});

test('rejects missing matches and missing Twitch config', async () => {
  const empty = makeFake(null);
  const { deps, calls } = makeDeps();
  await assert.rejects(
    () => generateMatchVods(empty, MATCH_ID, deps),
    (error) => /MATCH_NOT_FOUND/.test(error.message) && error.status === 404,
  );

  const fake = makeFake(baseMatch());
  await assert.rejects(
    () => generateMatchVods(fake, MATCH_ID, { ...deps, config: null }),
    (error) => /TWITCH_NOT_CONFIGURED/.test(error.message) && error.status === 500,
  );
  assert.deepEqual(calls.list, []);
  assert.equal(fake.calls.updates.length, 0);
});
