import test from 'node:test';
import assert from 'node:assert/strict';
import { handleVerifyLiveReady } from '../supabase/functions/_shared/verifyLiveReady.ts';
import { TwitchApiError } from '../supabase/functions/_shared/twitch.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const MATCH_ID = 'bbbbbbb1-0000-4000-8000-000000000001';
const URL = 'https://example.test/functions/v1/verify-live-ready';
const CFG = { clientId: 'test-client', clientSecret: 'test-secret' };

const P1_STREAM = {
  id: 's1',
  user_id: '1001',
  user_login: 'alphatv',
  user_name: 'AlphaTV',
  game_name: 'Call of Duty: Warzone',
  title: 'Ranked grind',
  started_at: '2026-12-24T11:30:00.000Z',
  type: 'live',
};

const P2_STREAM = {
  id: 's2',
  user_id: '1002',
  user_login: 'bravotv',
  user_name: 'BravoTV',
  game_name: 'Call of Duty: Warzone',
  title: 'WZ Ranked',
  started_at: '2026-12-24T11:45:00.000Z',
  type: 'live',
};

// Opponent (p2) passed the live check earlier and is waiting for the caller (p1).
const P2_SNAPSHOT = {
  p2_stream_id: 's2',
  p2_stream_started_at: P2_STREAM.started_at,
  p2_game_name: P2_STREAM.game_name,
  p2_stream_title: P2_STREAM.title,
  p2_twitch_user_id: '1002',
  twitch_stream_p2: 'bravotv',
};

function readyRequest({ token = 'tok-p1', body = { match_id: MATCH_ID }, method = 'POST' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request(URL, {
    method,
    headers,
    body:
      method === 'GET' || method === 'OPTIONS'
        ? undefined
        : typeof body === 'string'
          ? body
          : JSON.stringify(body),
  });
}

function makeMatch(overrides = {}) {
  return {
    id: MATCH_ID,
    status: 'locked',
    player_a: P1,
    player_b: P2,
    teammate1_id: null,
    teammate2_id: null,
    match_started_at: null,
    match_ended_at: null,
    match_deadline: '2026-12-24T13:00:00.000Z',
    p1_stream_id: null,
    p2_stream_id: null,
    p1_stream_started_at: null,
    p2_stream_started_at: null,
    p1_game_name: null,
    p2_game_name: null,
    p1_stream_title: null,
    p2_stream_title: null,
    p1_twitch_user_id: null,
    p2_twitch_user_id: null,
    p1_eventsub_id: null,
    p2_eventsub_id: null,
    p1_disconnected_at: null,
    p2_disconnected_at: null,
    dispute_status: 'none',
    dispute_reason: null,
    admin_notes: null,
    confirmation_deadline: null,
    ...overrides,
  };
}

function makeSeed({ matchOverrides = {}, profiles, rules = [{ id: true, match_expiration_mins: 90 }], rpc } = {}) {
  return {
    rpc,
    tables: {
      matches: [makeMatch(matchOverrides)],
      profiles: profiles ?? [
        { id: P1, username: 'alpha', twitch_user_id: '1001', twitch_username: 'alphatv' },
        { id: P2, username: 'bravo', twitch_user_id: '1002', twitch_username: 'bravotv' },
        { id: P3, username: 'charlie', twitch_user_id: '1003', twitch_username: 'charlietv' },
      ],
      match_rules_settings: rules,
      match_messages: [],
    },
    authUsers: {
      'tok-p1': { id: P1, email: 'alpha@test.dev' },
      'tok-p2': { id: P2, email: 'bravo@test.dev' },
      'tok-p3': { id: P3, email: 'charlie@test.dev' },
    },
  };
}

function makeDeps(fake, { streams, subscriptions, order = [], ...overrides } = {}) {
  const liveStreams = streams ?? { '1001': P1_STREAM, '1002': P2_STREAM };
  const calls = { streamRequests: [], subscribed: [], deleted: [] };
  const deps = {
    supabase: fake,
    twitchConfig: () => CFG,
    now: () => NOW,
    getTwitchStreamByUserId: async (userId) => {
      calls.streamRequests.push(userId);
      return liveStreams[userId] ?? null;
    },
    createStreamOfflineSubscription: async (broadcasterId) => {
      calls.subscribed.push(broadcasterId);
      order.push(`sub:${broadcasterId}`);
      const entry = subscriptions?.[broadcasterId];
      if (entry instanceof Error) throw entry;
      return entry ?? { id: `sub-${broadcasterId}`, reused: false };
    },
    deleteEventSubSubscription: async (id) => {
      calls.deleted.push(id);
      order.push(`del:${id}`);
      return true;
    },
    ...overrides,
  };
  return { deps, calls, order };
}

function isClaimUpdate(filters) {
  return filters.some((filter) => filter.type === 'in' && filter.col === 'status');
}

function hasGuardedStartFilter(filters) {
  return filters.some((filter) => filter.type === 'is' && filter.col === 'match_started_at' && filter.val === null);
}

function messageInserts(fake) {
  return fake.calls.inserts.filter((entry) => entry.table === 'match_messages');
}

/* ------------------------------------------------------------------ */
/* Not-live rejections and guards                                      */
/* ------------------------------------------------------------------ */

test('rejects Ready with 409 NOT_LIVE when the caller is offline', async () => {
  const fake = createFakeSupabase(makeSeed());
  const { deps, calls } = makeDeps(fake, { streams: { '1002': P2_STREAM } });
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'NOT_LIVE');
  assert.match(body.message, /not live on Twitch/i);
  assert.deepEqual(calls.streamRequests, ['1001']);
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.calls.inserts.length, 0);
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'locked');
  assert.equal(row.p1_stream_id, null);
  assert.equal(row.match_started_at, null);
});

test('rejects Ready with 409 TWITCH_NOT_LINKED when the caller has no Twitch link', async () => {
  const fake = createFakeSupabase(
    makeSeed({
      profiles: [
        { id: P1, username: 'alpha', twitch_user_id: null, twitch_username: null },
        { id: P2, username: 'bravo', twitch_user_id: '1002', twitch_username: 'bravotv' },
      ],
    }),
  );
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'TWITCH_NOT_LINKED');
  assert.deepEqual(calls.streamRequests, []);
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.tables.matches[0].status, 'locked');
});

test('rejects Ready with 409 OTHER_NOT_LIVE and clears the stale opponent snapshot', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls } = makeDeps(fake, { streams: { '1001': P1_STREAM, '1002': null } });
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'OTHER_NOT_LIVE');
  assert.equal(body.other_offline, true);
  assert.match(body.message, /no longer live/i);
  assert.deepEqual(calls.streamRequests, ['1001', '1002']);
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.calls.updates.length, 2);
  const clear = fake.calls.updates[1];
  assert.equal(clear.patch.p2_stream_id, null);
  assert.equal(clear.patch.p2_stream_started_at, null);
  assert.equal(clear.patch.p2_game_name, null);
  assert.equal(clear.patch.p2_stream_title, null);
  assert.ok(hasGuardedStartFilter(clear.filters));
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(row.p1_stream_id, 's1');
  assert.equal(row.p2_stream_id, null);
  assert.equal(row.p2_stream_started_at, null);
  assert.equal(row.p2_game_name, null);
  assert.equal(row.p2_stream_title, null);
  assert.equal(row.p2_twitch_user_id, '1002');
  assert.equal(fake.calls.inserts.length, 0);
});

test('returns 502 TWITCH_API_ERROR when Twitch rejects the live check', async () => {
  const fake = createFakeSupabase(makeSeed());
  const { deps } = makeDeps(fake, {
    getTwitchStreamByUserId: async () => {
      throw new TwitchApiError(503, 'helix_down');
    },
  });
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'TWITCH_API_ERROR');
  assert.equal(fake.tables.matches[0].status, 'locked');
  assert.equal(fake.calls.updates.length, 0);
});

test('enforces auth, participant and Twitch-configuration guards', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { teammate1_id: P3 } }));
  const { deps } = makeDeps(fake);

  let res = await handleVerifyLiveReady(readyRequest({ token: null }), deps);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'AUTH_REQUIRED');

  res = await handleVerifyLiveReady(readyRequest({ token: 'tok-unknown' }), deps);
  assert.equal(res.status, 401);
  assert.equal((await res.json()).error, 'INVALID_TOKEN');

  res = await handleVerifyLiveReady(readyRequest({ token: 'tok-p3' }), deps);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'NOT_CAPTAIN');

  const outsider = createFakeSupabase(makeSeed());
  const outsiderDeps = makeDeps(outsider);
  res = await handleVerifyLiveReady(readyRequest({ token: 'tok-p3' }), outsiderDeps.deps);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'NOT_PARTICIPANT');

  const noConfigFake = createFakeSupabase(makeSeed());
  const noConfig = makeDeps(noConfigFake, { twitchConfig: () => null });
  res = await handleVerifyLiveReady(readyRequest(), noConfig.deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'TWITCH_NOT_CONFIGURED');
  assert.deepEqual(noConfig.calls.streamRequests, []);
  assert.equal(noConfigFake.calls.updates.length, 0);
});

test('answers CORS preflight without touching Supabase or Twitch', async () => {
  const fake = createFakeSupabase(makeSeed());
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest({ method: 'OPTIONS', token: null }), deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.deepEqual(calls.streamRequests, []);
  assert.equal(fake.calls.updates.length, 0);
});

/* ------------------------------------------------------------------ */
/* First Ready press and happy start                                   */
/* ------------------------------------------------------------------ */

test('first live player moves the match to ready_check and saves the stream snapshot', async () => {
  const fake = createFakeSupabase(makeSeed());
  const { deps, calls, order } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.both_live, false);
  assert.equal(body.status, 'ready_check');
  assert.equal(body.side, 'p1');
  assert.deepEqual(body.stream, {
    id: 's1',
    started_at: P1_STREAM.started_at,
    game_name: P1_STREAM.game_name,
    title: P1_STREAM.title,
  });
  assert.match(body.message, /Waiting for your opponent/i);
  assert.deepEqual(calls.subscribed, []);
  assert.deepEqual(order, []);
  assert.equal(fake.calls.updates.length, 2);

  const [snapshot, statusUpdate] = fake.calls.updates;
  assert.equal(snapshot.table, 'matches');
  assert.equal(snapshot.patch.p1_stream_id, 's1');
  assert.equal(snapshot.patch.p1_stream_started_at, P1_STREAM.started_at);
  assert.equal(snapshot.patch.p1_game_name, P1_STREAM.game_name);
  assert.equal(snapshot.patch.p1_stream_title, P1_STREAM.title);
  assert.equal(snapshot.patch.p1_twitch_user_id, '1001');
  assert.equal(snapshot.patch.twitch_stream_p1, 'alphatv');
  assert.equal(snapshot.patch.p1_disconnected_at, null);
  assert.ok(hasGuardedStartFilter(snapshot.filters));

  assert.equal(statusUpdate.patch.status, 'ready_check');
  assert.ok(statusUpdate.filters.some((f) => f.type === 'eq' && f.col === 'status' && f.val === 'locked'));

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.p1_stream_id, 's1');
  assert.equal(row.match_started_at, null);
  assert.equal(messageInserts(fake).length, 0);
});

test('second live player creates both EventSub subscriptions before starting the match', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls, order } = makeDeps(fake);
  fake.hooks.beforeUpdate = (table, filters) => {
    if (table === 'matches' && isClaimUpdate(filters)) order.push('claim');
  };

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.both_live, true);
  assert.equal(body.status, 'live');
  assert.equal(body.match_started_at, ISO_NOW);
  assert.deepEqual(body.subscriptions, { p1: 'sub-1001', p2: 'sub-1002' });
  assert.match(body.message, /Match started/i);

  assert.deepEqual(calls.streamRequests, ['1001', '1002']);
  assert.deepEqual(calls.subscribed, ['1001', '1002']);
  assert.deepEqual(calls.deleted, []);
  assert.deepEqual(order, ['sub:1001', 'sub:1002', 'claim']);

  assert.equal(fake.calls.updates.length, 2);
  const claim = fake.calls.updates[1];
  assert.equal(claim.patch.status, 'live');
  assert.equal(claim.patch.match_started_at, ISO_NOW);
  assert.equal(claim.patch.match_deadline, '2026-12-24T13:30:00.000Z');
  assert.equal(claim.patch.confirmation_deadline, null);
  assert.equal(claim.patch.dispute_status, 'none');
  assert.equal(claim.patch.dispute_reason, null);
  assert.equal(claim.patch.admin_notes, null);
  assert.equal(claim.patch.p1_eventsub_id, 'sub-1001');
  assert.equal(claim.patch.p2_eventsub_id, 'sub-1002');
  assert.deepEqual(claim.filters.find((f) => f.type === 'in' && f.col === 'status').vals, ['locked', 'ready_check']);
  assert.ok(hasGuardedStartFilter(claim.filters));
  assert.ok(claim.filters.some((f) => f.type === 'not' && f.col === 'p1_stream_id' && f.op === 'is' && f.val === null));
  assert.ok(claim.filters.some((f) => f.type === 'not' && f.col === 'p2_stream_id' && f.op === 'is' && f.val === null));

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'live');
  assert.equal(row.match_started_at, ISO_NOW);
  assert.equal(row.match_deadline, '2026-12-24T13:30:00.000Z');
  assert.equal(row.p1_eventsub_id, 'sub-1001');
  assert.equal(row.p2_eventsub_id, 'sub-1002');
  assert.equal(row.p1_stream_id, 's1');
  assert.equal(row.p2_stream_id, 's2');

  const notes = fake.tables.match_messages;
  assert.equal(notes.length, 1);
  assert.equal(notes[0].match_id, MATCH_ID);
  assert.equal(notes[0].kind, 'system');
  assert.equal(notes[0].sender_role, 'system');
  assert.match(notes[0].body, /Both players passed the Twitch live check/);
});

test('returns already_live without calling Twitch when the match is already live', async () => {
  const fake = createFakeSupabase(
    makeSeed({
      matchOverrides: {
        status: 'live',
        match_started_at: '2026-12-24T11:50:00.000Z',
        p1_eventsub_id: 'sub-1001',
        p2_eventsub_id: 'sub-1002',
        ...P2_SNAPSHOT,
      },
    }),
  );
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.already_live, true);
  assert.equal(body.status, 'live');
  assert.equal(body.match_started_at, '2026-12-24T11:50:00.000Z');
  assert.deepEqual(calls.streamRequests, []);
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.calls.updates.length, 0);
});

/* ------------------------------------------------------------------ */
/* EventSub rollback                                                   */
/* ------------------------------------------------------------------ */

test('EventSub failure on the second broadcaster rolls back the first subscription and does not start the match', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls, order } = makeDeps(fake, {
    subscriptions: { '1002': new TwitchApiError(503, 'eventsub_subscribe_failed: 503') },
  });

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error, 'EVENTSUB_SUBSCRIBE_FAILED');
  assert.match(body.message, /match was not started/i);

  assert.deepEqual(calls.streamRequests, ['1001', '1002']);
  assert.deepEqual(calls.subscribed, ['1001', '1002']);
  assert.deepEqual(calls.deleted, ['sub-1001']);
  assert.deepEqual(order, ['sub:1001', 'sub:1002', 'del:sub-1001']);

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(row.p1_eventsub_id, null);
  assert.equal(row.p2_eventsub_id, null);
  assert.equal(fake.calls.updates.length, 1, 'only the stream snapshot update ran; no start claim');
  assert.equal(fake.calls.updates.some((u) => u.patch.status === 'live'), false);
  assert.equal(messageInserts(fake).length, 0);
});

test('EventSub failure on the first broadcaster starts nothing and needs no cleanup', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls } = makeDeps(fake, {
    subscriptions: { '1001': new TwitchApiError(500, 'eventsub_subscribe_failed: 500') },
  });

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'EVENTSUB_SUBSCRIBE_FAILED');
  assert.deepEqual(calls.subscribed, ['1001']);
  assert.deepEqual(calls.deleted, []);
  assert.equal(fake.calls.updates.length, 1);
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(messageInserts(fake).length, 0);
});

test('EventSub rollback never deletes a subscription Twitch reported as reused', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls } = makeDeps(fake, {
    subscriptions: {
      '1001': { id: 'sub-existing-p1', reused: true },
      '1002': new TwitchApiError(500, 'eventsub_subscribe_failed: 500'),
    },
  });

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'EVENTSUB_SUBSCRIBE_FAILED');
  assert.deepEqual(calls.deleted, []);
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(row.p1_eventsub_id, null);
  assert.equal(row.p2_eventsub_id, null);
});

/* ------------------------------------------------------------------ */
/* Concurrent Ready presses                                            */
/* ------------------------------------------------------------------ */

test('concurrent Ready lost race keeps subscription ids stored on the live match and deletes only unused ones', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls, order } = makeDeps(fake, {
    subscriptions: {
      '1001': { id: 'sub-b-p1', reused: false },
      '1002': { id: 'sub-b-p2', reused: false },
    },
  });
  fake.hooks.beforeUpdate = (table, filters) => {
    if (table !== 'matches' || !isClaimUpdate(filters)) return;
    order.push('claim');
    // Simulate the winning Ready press: match is live and stores its own p1 id
    // plus the shared p2 subscription id that this losing request also created.
    Object.assign(fake.tables.matches[0], {
      status: 'live',
      match_started_at: '2026-12-24T12:00:00.500Z',
      p1_eventsub_id: 'sub-winner-p1',
      p2_eventsub_id: 'sub-b-p2',
    });
  };

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.both_live, true);
  assert.equal(body.already_live, true);
  assert.equal(body.status, 'live');
  assert.equal(body.match_started_at, '2026-12-24T12:00:00.500Z');

  assert.deepEqual(order, ['sub:1001', 'sub:1002', 'claim', 'del:sub-b-p1']);
  assert.deepEqual(calls.deleted, ['sub-b-p1']);
  assert.equal(messageInserts(fake).length, 0);

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'live');
  assert.equal(row.match_started_at, '2026-12-24T12:00:00.500Z');
  assert.equal(row.p1_eventsub_id, 'sub-winner-p1');
  assert.equal(row.p2_eventsub_id, 'sub-b-p2');
});

test('concurrent Ready lost race rolls back both new subscriptions when the match did not start', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls, order } = makeDeps(fake);
  fake.hooks.beforeUpdate = (table, filters) => {
    if (table !== 'matches' || !isClaimUpdate(filters)) return;
    order.push('claim');
    // Another request cleared the opponent snapshot without starting the match, so
    // the guarded start claim matches no row.
    Object.assign(fake.tables.matches[0], { p2_stream_id: null });
  };

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'START_FAILED');

  assert.deepEqual(order, ['sub:1001', 'sub:1002', 'claim', 'del:sub-1001', 'del:sub-1002']);
  assert.deepEqual(calls.deleted, ['sub-1001', 'sub-1002']);
  assert.equal(messageInserts(fake).length, 0);

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(row.p1_eventsub_id, null);
  assert.equal(row.p2_eventsub_id, null);
});

test('opponent-offline race returns already_live when a concurrent Ready started the match', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps } = makeDeps(fake, { streams: { '1001': P1_STREAM, '1002': null } });
  let guardedUpdates = 0;
  fake.hooks.beforeUpdate = (table, filters) => {
    if (table !== 'matches' || isClaimUpdate(filters)) return;
    if (!hasGuardedStartFilter(filters)) return;
    guardedUpdates += 1;
    // First guarded update is the caller snapshot save; the second is the
    // opponent-snapshot clear. Right before it runs, a concurrent Ready wins.
    if (guardedUpdates === 2) {
      Object.assign(fake.tables.matches[0], {
        status: 'live',
        match_started_at: '2026-12-24T12:00:01.000Z',
        p1_eventsub_id: 'sub-winner-1',
        p2_eventsub_id: 'sub-winner-2',
      });
    }
  };

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.already_live, true);
  assert.equal(body.status, 'live');
  assert.equal(body.match_started_at, '2026-12-24T12:00:01.000Z');

  const row = fake.tables.matches[0];
  assert.equal(row.status, 'live');
  assert.equal(row.p2_stream_id, 's2', 'live match keeps the opponent snapshot');
  assert.equal(row.p2_stream_started_at, P2_STREAM.started_at);
  assert.equal(row.p2_game_name, P2_STREAM.game_name);
  assert.equal(row.p1_eventsub_id, 'sub-winner-1');
  assert.equal(messageInserts(fake).length, 0);
});

/* ------------------------------------------------------------------ */
/* Save failure                                                        */
/* ------------------------------------------------------------------ */

test('returns 500 READY_SAVE_FAILED when the stream snapshot update fails', async () => {
  const seed = makeSeed();
  seed.failures = { 'matches.update': { times: 1, message: 'db down' } };
  const fake = createFakeSupabase(seed);
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'READY_SAVE_FAILED');
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.tables.matches[0].status, 'locked');
  assert.equal(fake.tables.matches[0].match_started_at, null);
});

test('returns 500 START_FAILED and rolls back subscriptions when the start claim errors', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const { deps, calls } = makeDeps(fake);
  fake.hooks.beforeUpdate = (table, filters) => {
    if (table === 'matches' && isClaimUpdate(filters)) {
      fake.failures['matches.update'] = { times: 1, message: 'db down' };
    }
  };

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'START_FAILED');
  assert.deepEqual(calls.deleted, ['sub-1001', 'sub-1002']);
  assert.equal(messageInserts(fake).length, 0);
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
  assert.equal(row.p1_eventsub_id, null);
  assert.equal(row.p2_eventsub_id, null);
});

test('a failed EventSub cleanup does not hide the original subscribe failure', async () => {
  const fake = createFakeSupabase(makeSeed({ matchOverrides: { status: 'ready_check', ...P2_SNAPSHOT } }));
  const attempts = [];
  const { deps } = makeDeps(fake, {
    subscriptions: { '1002': new TwitchApiError(503, 'eventsub_subscribe_failed: 503') },
    deleteEventSubSubscription: async (id) => {
      attempts.push(id);
      throw new Error('twitch delete unavailable');
    },
  });

  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, 'EVENTSUB_SUBSCRIBE_FAILED');
  assert.deepEqual(attempts, ['sub-1001']);
  const row = fake.tables.matches[0];
  assert.equal(row.status, 'ready_check');
  assert.equal(row.match_started_at, null);
});

test('team match ready blocks the start with 409 TEAM_ENTRY_UNPAID until every member pays', async () => {
  const fake = createFakeSupabase(
    makeSeed({
      matchOverrides: {
        status: 'ready_check',
        format: '2v2',
        team_size: 2,
        team_payment_mode: 'split_entry',
        ...P2_SNAPSHOT,
      },
      rpc: { _h2h_team_entry_ready: () => ({ data: false, error: null }) },
    }),
  );
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 409);
  const body = await res.json();
  assert.equal(body.error, 'TEAM_ENTRY_UNPAID');
  assert.match(body.message, /pay their entry share/i);
  assert.deepEqual(calls.streamRequests, []);
  assert.deepEqual(calls.subscribed, []);
  assert.deepEqual(fake.calls.rpc, [{ name: '_h2h_team_entry_ready', args: { p_match_id: MATCH_ID } }]);
  assert.equal(fake.tables.matches[0].status, 'ready_check');
  assert.equal(fake.tables.matches[0].match_started_at, null);
});

test('team match ready starts when every entry share is paid and the captains are live', async () => {
  const fake = createFakeSupabase(
    makeSeed({
      matchOverrides: {
        status: 'ready_check',
        format: '3v3',
        team_size: 3,
        team_payment_mode: 'captain_covers',
        ...P2_SNAPSHOT,
      },
      rpc: { _h2h_team_entry_ready: () => ({ data: true, error: null }) },
    }),
  );
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status, 'live');
  assert.equal(fake.tables.matches[0].status, 'live');
  assert.deepEqual(calls.subscribed, ['1001', '1002']);
  assert.deepEqual(fake.calls.rpc, [{ name: '_h2h_team_entry_ready', args: { p_match_id: MATCH_ID } }]);
});

test('team match ready fails closed with 500 when the team entry check is unavailable', async () => {
  const fake = createFakeSupabase(
    makeSeed({
      matchOverrides: {
        status: 'ready_check',
        format: '2v2',
        team_size: 2,
        team_payment_mode: 'split_entry',
        ...P2_SNAPSHOT,
      },
    }),
  );
  delete fake.rpc;
  const { deps, calls } = makeDeps(fake);
  const res = await handleVerifyLiveReady(readyRequest(), deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'TEAM_ENTRY_CHECK_FAILED');
  assert.deepEqual(calls.streamRequests, []);
  assert.deepEqual(calls.subscribed, []);
  assert.equal(fake.tables.matches[0].status, 'ready_check');
  assert.equal(fake.tables.matches[0].match_started_at, null);
});

test('rejects malformed bodies and malformed match ids with 400 before touching Supabase or Twitch', async () => {
  const fake = createFakeSupabase(makeSeed());
  const { deps, calls } = makeDeps(fake);

  let res = await handleVerifyLiveReady(readyRequest({ body: 'null' }), deps);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'BAD_REQUEST');

  res = await handleVerifyLiveReady(readyRequest({ body: 'not json' }), deps);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'BAD_REQUEST');

  res = await handleVerifyLiveReady(readyRequest({ body: { match_id: '------------------------------------' } }), deps);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'INVALID_MATCH');

  res = await handleVerifyLiveReady(readyRequest({ body: {} }), deps);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'INVALID_MATCH');

  assert.deepEqual(calls.streamRequests, []);
  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.calls.selects.length, 0);
});
