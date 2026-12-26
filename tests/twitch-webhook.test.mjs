import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleTwitchWebhook, verifyTwitchSignature } from '../supabase/functions/_shared/twitchWebhook.ts';
import { subscriptionsToCleanup } from '../supabase/functions/_shared/twitch.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

const SECRET = 'test-webhook-secret-0123456789';
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const ISO_NOW = new Date(NOW).toISOString();
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const MATCH_ID = 'aaaaaaa1-0000-4000-8000-000000000001';
const MATCH_ID_2 = 'aaaaaaa2-0000-4000-8000-000000000002';
const URL = 'https://example.test/functions/v1/twitch-eventsub-webhook';

function sign(messageId, timestamp, body, secret = SECRET) {
  return `sha256=${createHmac('sha256', secret).update(messageId + timestamp + body).digest('hex')}`;
}

function makeRequest({
  body,
  messageId = 'msg-1',
  timestamp = ISO_NOW,
  messageType = 'notification',
  secret = SECRET,
  signature,
  method = 'POST',
  subscriptionType = 'stream.offline',
  omitHeaders = false,
}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = {
    'Content-Type': 'application/json',
    'Twitch-Eventsub-Subscription-Type': subscriptionType,
  };
  if (!omitHeaders) {
    headers['Twitch-Eventsub-Message-Id'] = messageId;
    headers['Twitch-Eventsub-Message-Timestamp'] = timestamp;
    headers['Twitch-Eventsub-Message-Type'] = messageType;
    headers['Twitch-Eventsub-Message-Signature'] = signature ?? sign(messageId, timestamp, raw, secret);
  }
  return new Request(URL, { method, headers, body: method === 'GET' ? undefined : raw });
}

function offlineEvent(broadcasterId, login) {
  return {
    subscription: {
      id: 'sub-1',
      type: 'stream.offline',
      version: '1',
      status: 'enabled',
      condition: { broadcaster_user_id: broadcasterId },
      transport: { method: 'webhook', callback: URL },
    },
    event: {
      broadcaster_user_id: broadcasterId,
      broadcaster_user_login: login,
      broadcaster_user_name: login,
      type: 'stream.offline',
    },
  };
}

function baseMatch(overrides = {}) {
  return {
    id: MATCH_ID,
    status: 'live',
    match_started_at: '2026-12-24T11:00:00.000Z',
    match_ended_at: null,
    player_a: P1,
    player_b: P2,
    game_id: 'warzone',
    format_name: 'Warzone Kill Race',
    entry_fee: 25,
    prize_pool: 50,
    p1_twitch_user_id: '1001',
    p2_twitch_user_id: '1002',
    p1_disconnected_at: null,
    p2_disconnected_at: null,
    dispute_status: 'none',
    dispute_reason: null,
    disputed_at: null,
    confirmation_deadline: '2026-12-24T11:10:00.000Z',
    ...overrides,
  };
}

function baseSeed({ matches, disputes = [], flags = [], failures = {}, throwOn, hooks } = {}) {
  return {
    tables: {
      matches: matches ?? [baseMatch()],
      profiles: [
        { id: P1, username: 'alpha', twitch_username: 'alphatv' },
        { id: P2, username: 'bravo', twitch_username: 'bravotv' },
      ],
      disputes,
      anti_cheat_flags: flags,
      match_messages: [],
    },
    failures,
    throwOn,
    hooks,
  };
}

function makeDeps(fake, overrides = {}) {
  const vodCalls = [];
  return {
    vodCalls,
    deps: {
      supabase: fake,
      webhookSecret: SECRET,
      now: () => NOW,
      retryDelaysMs: [0],
      generateVods: async (_supabase, matchId) => {
        vodCalls.push(matchId);
        return {
          ok: true,
          p1: { vod_url: 'https://www.twitch.tv/videos/1', note: null },
          p2: { vod_url: 'https://www.twitch.tv/videos/2', note: null },
        };
      },
      ...overrides,
    },
  };
}

const count = (fake, table, key) => fake.calls[key].filter((call) => call.table === table).length;

/* ------------------------------------------------------------------ */
/* Signature + request guards                                          */
/* ------------------------------------------------------------------ */

test('verifyTwitchSignature accepts a valid Twitch signature and rejects tampering', async () => {
  const body = '{"hello":"world"}';
  const sig = sign('id-1', ISO_NOW, body);
  assert.equal(await verifyTwitchSignature(SECRET, 'id-1', ISO_NOW, body, sig), true);
  assert.equal(await verifyTwitchSignature(SECRET, 'id-1', ISO_NOW, body, sig.toUpperCase().replace('SHA256=', 'sha256=')), true);
  assert.equal(await verifyTwitchSignature(SECRET, 'id-1', ISO_NOW, body + ' ', sig), false);
  assert.equal(await verifyTwitchSignature(SECRET, 'id-2', ISO_NOW, body, sig), false);
  assert.equal(await verifyTwitchSignature(SECRET, 'id-1', '2026-12-24T12:00:01.000Z', body, sig), false);
  assert.equal(await verifyTwitchSignature('other-secret-0123456789', 'id-1', ISO_NOW, body, sig), false);
});

test('webhook rejects non-POST, missing headers and bad signatures', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps } = makeDeps(fake);
  const body = offlineEvent('1001', 'alphatv');

  const getRes = await handleTwitchWebhook(makeRequest({ body, method: 'GET' }), deps);
  assert.equal(getRes.status, 405);

  const missing = await handleTwitchWebhook(makeRequest({ body, omitHeaders: true }), deps);
  assert.equal(missing.status, 403);
  assert.equal((await missing.json()).error, 'INVALID_SIGNATURE');

  const badSig = await handleTwitchWebhook(makeRequest({ body, signature: 'sha256=' + '0'.repeat(64) }), deps);
  assert.equal(badSig.status, 403);
  assert.equal((await badSig.json()).error, 'INVALID_SIGNATURE');

  const wrongSecret = await handleTwitchWebhook(makeRequest({ body, secret: 'wrong-secret-0123456789' }), deps);
  assert.equal(wrongSecret.status, 403);

  const tampered = await handleTwitchWebhook(
    makeRequest({ body, signature: sign('msg-1', ISO_NOW, JSON.stringify(body) + 'x') }),
    deps,
  );
  assert.equal(tampered.status, 403);

  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.calls.inserts.length, 0);
});

test('webhook returns 500 when no webhook secret is configured', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps } = makeDeps(fake, { webhookSecret: null });
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'WEBHOOK_NOT_CONFIGURED');
});

test('webhook rejects messages older than 10 minutes (replay guard)', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps, vodCalls } = makeDeps(fake);
  const stale = new Date(NOW - 10 * 60 * 1000 - 1000).toISOString();
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv'), timestamp: stale }), deps);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'STALE_MESSAGE');
  const freshEdge = new Date(NOW - 9 * 60 * 1000).toISOString();
  const ok = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv'), timestamp: freshEdge }), deps);
  assert.equal(ok.status, 204);
  assert.deepEqual(vodCalls, [MATCH_ID]);
});

test('webhook echoes the challenge as plain text with HTTP 200', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps } = makeDeps(fake);
  const res = await handleTwitchWebhook(
    makeRequest({ body: { challenge: 'pogchamp-challenge-123' }, messageType: 'webhook_callback_verification' }),
    deps,
  );
  assert.equal(res.status, 200);
  assert.match(res.headers.get('Content-Type') ?? '', /^text\/plain/);
  assert.equal(await res.text(), 'pogchamp-challenge-123');
  assert.equal(fake.calls.updates.length, 0);

  const badJson = await handleTwitchWebhook(
    makeRequest({ body: 'not-json', messageType: 'webhook_callback_verification' }),
    deps,
  );
  assert.equal(badJson.status, 400);
});

test('webhook acknowledges revocations and unrelated topics without side effects', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps, vodCalls } = makeDeps(fake);

  const revoked = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv'), messageType: 'revocation' }), deps);
  assert.equal(revoked.status, 204);

  const online = offlineEvent('1001', 'alphatv');
  online.subscription.type = 'stream.online';
  const onlineRes = await handleTwitchWebhook(makeRequest({ body: online, subscriptionType: 'stream.online', messageId: 'msg-online' }), deps);
  assert.equal(onlineRes.status, 204);

  const badBroadcaster = offlineEvent('not-a-number', 'alphatv');
  const badIdRes = await handleTwitchWebhook(makeRequest({ body: badBroadcaster, messageId: 'msg-bad-id' }), deps);
  assert.equal(badIdRes.status, 204);

  assert.equal(fake.calls.selects.length, 0);
  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.calls.inserts.length, 0);
  assert.deepEqual(vodCalls, []);
});

test('webhook ignores stream.offline when no active match is found, and queries the right filters', async () => {
  const fake = createFakeSupabase(baseSeed({ matches: [] }));
  const { deps, vodCalls } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 204);

  const lookup = fake.calls.selects.find((call) => call.table === 'matches');
  const filters = lookup.filters;
  assert.ok(filters.some((f) => f.type === 'is' && f.col === 'match_ended_at' && f.val === null));
  assert.ok(filters.some((f) => f.type === 'not' && f.col === 'match_started_at' && f.op === 'is' && f.val === null));
  assert.ok(filters.some((f) => f.type === 'in' && f.col === 'status' && f.vals.join(',') === 'live,score_reported,disputed'));
  assert.ok(filters.some((f) => f.type === 'or' && f.expr === 'p1_twitch_user_id.eq.1001,p2_twitch_user_id.eq.1001'));

  assert.equal(fake.calls.updates.length, 0);
  assert.equal(fake.calls.inserts.length, 0);
  assert.deepEqual(vodCalls, []);
});

/* ------------------------------------------------------------------ */
/* stream.offline during an active match                               */
/* ------------------------------------------------------------------ */

test('stream.offline from Player 1 flags the disconnect, freezes prize release and opens a staff case', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps, vodCalls } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);

  assert.equal(res.status, 204);

  const update = fake.calls.updates.find((call) => call.table === 'matches');
  assert.ok(update, 'match was updated');
  assert.equal(update.patch.p1_disconnected_at, ISO_NOW);
  assert.equal(update.patch.dispute_status, 'flagged_disconnect');
  assert.equal(update.patch.status, 'disputed');
  assert.equal(update.patch.disputed_at, ISO_NOW);
  assert.equal(update.patch.confirmation_deadline, null);
  assert.equal(
    update.patch.dispute_reason,
    `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`,
  );
  assert.ok(update.filters.some((f) => f.type === 'eq' && f.col === 'id' && f.val === MATCH_ID));
  assert.ok(update.filters.some((f) => f.type === 'is' && f.col === 'match_ended_at' && f.val === null));
  assert.ok(update.filters.some((f) => f.type === 'is' && f.col === 'p1_disconnected_at' && f.val === null));

  const match = fake.tables.matches[0];
  assert.equal(match.status, 'disputed');
  assert.equal(match.dispute_status, 'flagged_disconnect');
  assert.equal(match.p1_disconnected_at, ISO_NOW);
  assert.equal(match.p2_disconnected_at, null);

  const disputeInsert = fake.calls.inserts.find((call) => call.table === 'disputes');
  assert.ok(disputeInsert, 'staff dispute case created');
  assert.equal(disputeInsert.row.match_id, MATCH_ID);
  assert.equal(disputeInsert.row.opened_by, null);
  assert.equal(disputeInsert.row.player_a, P1);
  assert.equal(disputeInsert.row.player_b, P2);
  assert.equal(disputeInsert.row.entry_fee, 25);
  assert.equal(disputeInsert.row.pot, 50);
  assert.equal(disputeInsert.row.status, 'open');
  assert.deepEqual(disputeInsert.row.flagged_signals, ['stream_offline']);
  assert.equal(disputeInsert.row.reason, `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}`);
  assert.match(disputeInsert.row.details, /Automatic prize release is frozen for admin review\.$/);
  const dispute = fake.tables.disputes[0];
  assert.ok(dispute?.id);

  const flagInsert = fake.calls.inserts.find((call) => call.table === 'anti_cheat_flags');
  assert.ok(flagInsert, 'anti-cheat flag created');
  assert.equal(flagInsert.row.type, 'stream_offline');
  assert.equal(flagInsert.row.user_id, P1);
  assert.equal(flagInsert.row.username, 'alpha');
  assert.equal(flagInsert.row.match_id, MATCH_ID);
  assert.equal(flagInsert.row.dispute_id, dispute.id);
  assert.equal(flagInsert.row.twitch_event_id, 'msg-1');
  assert.equal(flagInsert.row.source, 'twitch_eventsub');
  assert.equal(fake.tables.anti_cheat_flags.length, 1);

  const messageInsert = fake.calls.inserts.find((call) => call.table === 'match_messages');
  assert.ok(messageInsert, 'system chat note appended');
  assert.equal(messageInsert.row.kind, 'system');
  assert.equal(messageInsert.row.sender_name, 'System');
  assert.match(messageInsert.row.body, /Player 1 \(@alpha\) stream went offline mid-match/);
  assert.match(messageInsert.row.body, /automatic prize release is frozen/i);

  assert.deepEqual(vodCalls, [MATCH_ID]);
});

test('stream.offline from Player 2 records p2_disconnected_at and mentions Player 2', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1002', 'bravotv'), messageId: 'msg-p2' }), deps);
  assert.equal(res.status, 204);

  const update = fake.calls.updates.find((call) => call.table === 'matches');
  assert.equal(update.patch.p2_disconnected_at, ISO_NOW);
  assert.equal(update.patch.p1_disconnected_at, undefined);
  assert.match(update.patch.dispute_reason, /^Player 2 \(@bravo\) stream went offline mid-match/);
  assert.ok(update.filters.some((f) => f.type === 'is' && f.col === 'p2_disconnected_at' && f.val === null));

  const flag = fake.tables.anti_cheat_flags[0];
  assert.equal(flag.user_id, P2);
  assert.equal(flag.username, 'bravo');
  assert.equal(fake.tables.matches[0].p2_disconnected_at, ISO_NOW);
});

test('second disconnect keeps flagged_disconnect, appends the note and reuses the open case', async () => {
  const prior = `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`;
  const fake = createFakeSupabase(
    baseSeed({
      matches: [
        baseMatch({
          status: 'disputed',
          dispute_status: 'flagged_disconnect',
          dispute_reason: prior,
          p1_disconnected_at: ISO_NOW,
          disputed_at: ISO_NOW,
        }),
      ],
      disputes: [{ id: 'disp-existing', match_id: MATCH_ID, status: 'open', created_at: ISO_NOW }],
      flags: [{ id: 'flag-1', twitch_event_id: 'msg-1', dispute_id: 'disp-existing' }],
    }),
  );
  const { deps } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1002', 'bravotv'), messageId: 'msg-2' }), deps);
  assert.equal(res.status, 204);

  const update = fake.calls.updates.find((call) => call.table === 'matches');
  assert.equal(update.patch.p2_disconnected_at, ISO_NOW);
  assert.equal(update.patch.dispute_status, 'flagged_disconnect');
  assert.equal(update.patch.status, 'disputed');
  assert.equal(
    update.patch.dispute_reason,
    `${prior}\nPlayer 2 (@bravo) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`,
  );
  assert.equal(update.patch.disputed_at, ISO_NOW);

  assert.equal(count(fake, 'disputes', 'inserts'), 0, 'existing open case is reused');
  const flag = fake.tables.anti_cheat_flags.find((row) => row.twitch_event_id === 'msg-2');
  assert.equal(flag.dispute_id, 'disp-existing');
  assert.equal(fake.tables.match_messages.length, 1);
  assert.equal(fake.tables.disputes.length, 1);
});

test('duplicate Twitch delivery does not repeat the claim, case, flag or chat note', async () => {
  const fake = createFakeSupabase(baseSeed());
  const { deps, vodCalls } = makeDeps(fake);
  const body = offlineEvent('1001', 'alphatv');

  assert.equal((await handleTwitchWebhook(makeRequest({ body }), deps)).status, 204);
  assert.equal((await handleTwitchWebhook(makeRequest({ body }), deps)).status, 204);

  assert.equal(count(fake, 'matches', 'updates'), 1, 'guarded claim runs once');
  assert.equal(fake.calls.inserts.filter((c) => c.table === 'disputes').length, 1);
  assert.equal(fake.calls.inserts.filter((c) => c.table === 'anti_cheat_flags').length, 2, 'second flag insert hits 23505');
  assert.equal(fake.tables.anti_cheat_flags.length, 1);
  assert.equal(fake.calls.inserts.filter((c) => c.table === 'match_messages').length, 1, 'no duplicate chat note');
  assert.equal(fake.tables.match_messages.length, 1);
  assert.equal(fake.tables.matches[0].p1_disconnected_at, ISO_NOW, 'first disconnect time kept');
  assert.equal(fake.tables.disputes.length, 1);
  assert.deepEqual(vodCalls, [MATCH_ID, MATCH_ID], 'VOD refresh still runs on the retry');
});

test('retry after a partial failure completes the prize freeze and opens the case', async () => {
  const failures = { 'disputes.insert': { times: 1, message: 'simulated database error' } };
  const fake = createFakeSupabase(baseSeed({ failures }));
  const { deps, vodCalls } = makeDeps(fake);
  const body = offlineEvent('1001', 'alphatv');

  // First delivery: match claim succeeds, dispute insert fails -> 500 so Twitch retries.
  const first = await handleTwitchWebhook(makeRequest({ body }), deps);
  assert.equal(first.status, 500);
  assert.equal((await first.json()).error, 'DISPUTE_INSERT_FAILED');
  assert.equal(fake.tables.matches[0].p1_disconnected_at, ISO_NOW, 'prize release is already frozen after the claim');
  assert.equal(fake.tables.matches[0].dispute_status, 'flagged_disconnect');
  assert.equal(fake.tables.matches[0].status, 'disputed');
  assert.equal(fake.tables.disputes.length, 0);
  assert.equal(fake.tables.anti_cheat_flags.length, 0);
  assert.equal(fake.tables.match_messages.length, 0);
  assert.deepEqual(vodCalls, []);

  // Twitch retry with the same message id: the claim step is skipped and the rest completes.
  const retry = await handleTwitchWebhook(makeRequest({ body }), deps);
  assert.equal(retry.status, 204);
  assert.equal(count(fake, 'matches', 'updates'), 1, 'disconnect timestamp is not overwritten');
  assert.equal(fake.tables.disputes.length, 1);
  assert.equal(fake.tables.anti_cheat_flags.length, 1);
  assert.equal(fake.tables.anti_cheat_flags[0].dispute_id, fake.tables.disputes[0].id);
  assert.equal(fake.tables.anti_cheat_flags[0].twitch_event_id, 'msg-1');
  assert.deepEqual(vodCalls, [MATCH_ID]);
});

test('a repeat delivery after a flag-insert failure still creates the flag, links the case and writes the chat note once', async () => {
  const failures = { 'anti_cheat_flags.insert': { times: 1, message: 'temporary flag outage' } };
  const fake = createFakeSupabase(baseSeed({ failures }));
  const { deps } = makeDeps(fake);
  const body = offlineEvent('1001', 'alphatv');

  const first = await handleTwitchWebhook(makeRequest({ body }), deps);
  assert.equal(first.status, 500);
  assert.equal(fake.tables.matches[0].dispute_status, 'flagged_disconnect');
  assert.equal(fake.tables.disputes.length, 1);
  assert.equal(fake.tables.anti_cheat_flags.length, 0);
  assert.equal(fake.tables.match_messages.length, 0);

  const retry = await handleTwitchWebhook(makeRequest({ body }), deps);
  assert.equal(retry.status, 204);
  assert.equal(fake.tables.anti_cheat_flags.length, 1);
  assert.equal(fake.tables.anti_cheat_flags[0].dispute_id, fake.tables.disputes[0].id);
  assert.equal(fake.tables.disputes.length, 1, 'case is reused, not duplicated');
  assert.equal(fake.tables.match_messages.length, 1, 'chat note is written by the retry that created the flag');
  assert.match(fake.tables.match_messages[0].body, /Player 1 \(@alpha\) stream went offline mid-match/);
  assert.match(fake.tables.match_messages[0].body, /automatic prize release is frozen/i);

  // A further duplicate delivery after everything is stored must not add another note.
  const third = await handleTwitchWebhook(makeRequest({ body }), deps);
  assert.equal(third.status, 204);
  assert.equal(fake.tables.match_messages.length, 1);
  assert.equal(fake.tables.disputes.length, 1);
  assert.equal(fake.tables.anti_cheat_flags.length, 1);
});

test('stream.offline that arrives after the match ended is ignored', async () => {
  const hooks = {
    beforeUpdate(table) {
      if (table === 'matches') {
        fake.tables.matches[0].match_ended_at = ISO_NOW;
        fake.tables.matches[0].status = 'completed';
      }
    },
  };
  const fake = createFakeSupabase(baseSeed({ hooks }));
  const { deps, vodCalls } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 204);
  assert.equal(fake.calls.inserts.length, 0);
  assert.equal(fake.tables.matches[0].p1_disconnected_at, null);
  assert.deepEqual(vodCalls, []);
});

test('two active matches for one broadcaster are both flagged with distinct event ids', async () => {
  const fake = createFakeSupabase(
    baseSeed({ matches: [baseMatch(), baseMatch({ id: MATCH_ID_2, status: 'score_reported' })] }),
  );
  const { deps, vodCalls } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 204);
  assert.equal(count(fake, 'matches', 'updates'), 2);
  assert.equal(fake.tables.disputes.length, 2);
  assert.deepEqual(
    fake.tables.anti_cheat_flags.map((row) => row.twitch_event_id).sort(),
    [`msg-1:${MATCH_ID}`, `msg-1:${MATCH_ID_2}`].sort(),
  );
  assert.equal(fake.tables.match_messages.length, 2);
  assert.deepEqual(vodCalls.sort(), [MATCH_ID, MATCH_ID_2].sort());
});

test('an unexpected database failure returns 500 so Twitch retries the event', async () => {
  const fake = createFakeSupabase(baseSeed({ throwOn: { 'matches.select': 'connection lost' } }));
  const { deps, vodCalls } = makeDeps(fake);
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error, 'WEBHOOK_PROCESSING_FAILED');
  assert.deepEqual(vodCalls, []);
});

test('subscriptionsToCleanup only returns new ids that are not kept by the live match', () => {
  // Both created: no live row references them yet -> both are cleaned up.
  assert.deepEqual(
    subscriptionsToCleanup({ p1: 'sub-a', p2: 'sub-b' }, { p1: false, p2: false }),
    ['sub-a', 'sub-b'],
  );
  // p2 was reused from a concurrent Ready press and stored on the live row -> keep it.
  assert.deepEqual(
    subscriptionsToCleanup({ p1: 'sub-a', p2: 'sub-b' }, { p1: false, p2: false }, [null, 'sub-b']),
    ['sub-a'],
  );
  // Reused subscriptions are never deleted by this request.
  assert.deepEqual(
    subscriptionsToCleanup({ p1: 'sub-a', p2: 'sub-b' }, { p1: true, p2: false }),
    ['sub-b'],
  );
  // Nothing created -> nothing to clean up.
  assert.deepEqual(subscriptionsToCleanup({ p1: null, p2: 'sub-b' }, { p1: false, p2: true }), []);
});

/* ------------------------------------------------------------------ */
/* Background VOD refresh retries                                      */
/* ------------------------------------------------------------------ */

test('VOD refresh retries while Twitch has not published the archive yet', async () => {
  const fake = createFakeSupabase(baseSeed());
  let attempts = 0;
  const { deps } = makeDeps(fake, {
    retryDelaysMs: [0, 0, 0],
    generateVods: async () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          ok: true,
          p1: { vod_url: null, note: 'VOD_NOT_READY' },
          p2: { vod_url: 'https://www.twitch.tv/videos/2', note: null },
        };
      }
      if (attempts === 2) throw new Error('temporary twitch error');
      return {
        ok: true,
        p1: { vod_url: 'https://www.twitch.tv/videos/1', note: null },
        p2: { vod_url: 'https://www.twitch.tv/videos/2', note: null },
      };
    },
  });
  const res = await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), deps);
  assert.equal(res.status, 204);
  assert.equal(attempts, 3);
});

test('VOD refresh stops retrying once both players have links or do not need one', async () => {
  const notReady = { ok: true, p1: { vod_url: null, note: 'VOD_NOT_READY' }, p2: { vod_url: null, note: 'VOD_NOT_READY' } };
  const fakeA = createFakeSupabase(baseSeed());
  let callsA = 0;
  const a = makeDeps(fakeA, {
    retryDelaysMs: [0, 0, 0],
    generateVods: async () => {
      callsA += 1;
      return notReady;
    },
  });
  assert.equal((await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), a.deps)).status, 204);
  assert.equal(callsA, 3, 'stops after the configured attempts');

  const fakeB = createFakeSupabase(baseSeed());
  let callsB = 0;
  const b = makeDeps(fakeB, {
    retryDelaysMs: [0, 0, 0],
    generateVods: async () => {
      callsB += 1;
      return { ok: true, p1: { vod_url: null, note: 'NO_TWITCH_ACCOUNT' }, p2: { vod_url: null, note: 'NO_STREAM_ID' } };
    },
  });
  assert.equal((await handleTwitchWebhook(makeRequest({ body: offlineEvent('1001', 'alphatv') }), b.deps)).status, 204);
  assert.equal(callsB, 1, 'no retry when VODs are not expected');
});
