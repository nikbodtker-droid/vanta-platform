import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildScoreConfirmPayload,
  buildScoreReportPayload,
  buildStartWagerPayload,
  normalizeTwitchStreamUrl,
  resolveLinkedGamertag,
  startWagerIssue,
  workerGameSpec,
} from '../src/lib/aiMatchPayload.ts';
import {
  confirmAiMatchScore,
  reportAiMatchScore,
  startAiMatchWorker,
} from '../src/lib/aiMatchFlow.ts';

const MATCH_ID = 'bbbbbbb1-0000-4000-8000-000000000001';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

function warzoneMatch(overrides = {}) {
  return {
    id: MATCH_ID,
    game_id: 'warzone',
    player1_id: P1,
    player2_id: P2,
    player1_username: 'alpha',
    player2_username: 'bravo',
    twitch_stream_p1: 'alphatv',
    twitch_stream_p2: 'bravotv',
    ...overrides,
  };
}

const SIGNED_IN = { Authorization: 'Bearer session-token' };

const LINKED = {
  player1: { activision: 'Alpha#1234567', epic: 'AlphaEpic' },
  player2: { activision: 'Bravo#7654321', epic: 'BravoEpic' },
};

function okFetch(calls, body = { status: 'accepted', accepted: true, match_id: MATCH_ID }) {
  return async (url, init) => {
    if (calls) calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return Response.json(body);
  };
}

test('maps app game ids only to games the stream worker can score', () => {
  const warzone = workerGameSpec('warzone');
  assert.equal(warzone.game, 'warzone');
  assert.equal(warzone.wager_config.type, 'highest_total');
  assert.equal(warzone.wager_config.metric, 'kills');
  assert.deepEqual(warzone.account_keys, ['activision']);

  const apex = workerGameSpec('apex');
  assert.equal(apex.game, 'apex_legends');
  assert.deepEqual(apex.wager_config.tie_breakers, []);

  const halo = workerGameSpec('halo-infinite');
  assert.equal(halo.game, 'halo');
  assert.deepEqual(halo.wager_config.tie_breakers, []);

  assert.equal(workerGameSpec('r6siege').game, 'rainbow_six_siege');
  assert.equal(workerGameSpec('r6siege').wager_config.round_metric, 'round_score');
  assert.equal(workerGameSpec('nba2k27').wager_config.metric, 'pts');
  assert.equal(workerGameSpec('tekken8').wager_config.rounds_to_win, 2);
  assert.equal(workerGameSpec('sf6').game, 'street_fighter');

  // Unsupported titles (no stream-worker metric, no start config) are skipped.
  assert.equal(workerGameSpec('valorant'), null);
  assert.equal(workerGameSpec('rocket-league'), null);
  assert.equal(workerGameSpec('mlb26'), null);
  assert.equal(workerGameSpec('madden27'), null);
  assert.equal(workerGameSpec('mw4'), null);
  assert.equal(workerGameSpec(''), null);
});

test('resolves linked in-game gamertags and builds a start-wager payload', () => {
  assert.equal(resolveLinkedGamertag(LINKED.player1, ['activision']), 'Alpha#1234567');
  assert.equal(resolveLinkedGamertag({ ea: 'EAOnly' }, ['apex', 'ea']), 'EAOnly');
  assert.equal(resolveLinkedGamertag({ activision: '   ' }, ['activision']), null);
  assert.equal(resolveLinkedGamertag(null, ['activision']), null);

  const payload = buildStartWagerPayload(warzoneMatch(), LINKED);
  assert.equal(payload.match_id, MATCH_ID);
  assert.equal(payload.game, 'warzone');
  assert.equal(payload.player1_stream_url, 'https://www.twitch.tv/alphatv');
  assert.equal(payload.player2_stream_url, 'https://www.twitch.tv/bravotv');
  // The worker verifies the in-game ID, not the website username.
  assert.equal(payload.player1_gamertag, 'Alpha#1234567');
  assert.equal(payload.player2_gamertag, 'Bravo#7654321');
  assert.equal(payload.player1_id, P1);
  assert.equal(payload.player2_id, P2);
  assert.equal(payload.wager_config.type, 'highest_total');

  // Falls back to linked Twitch channel and username only when no linked tag exists.
  const fallback = buildStartWagerPayload(
    warzoneMatch({ twitch_stream_p2: null, p2_twitch_username: 'bravo_live' }),
    { player1: { activision: 'Alpha#1234567' }, player2: null },
  );
  assert.equal(fallback.player2_stream_url, 'https://www.twitch.tv/bravo_live');
  assert.equal(fallback.player1_gamertag, 'Alpha#1234567');
  assert.equal(fallback.player2_gamertag, 'bravo');

  assert.equal(normalizeTwitchStreamUrl('https://www.twitch.tv/AlphaTV'), 'https://www.twitch.tv/AlphaTV');
  assert.equal(normalizeTwitchStreamUrl('not a channel!'), null);
  assert.equal(buildStartWagerPayload(warzoneMatch({ twitch_stream_p2: null }), LINKED), null);
  assert.equal(buildStartWagerPayload(warzoneMatch({ game_id: 'mw4' }), LINKED), null);

  assert.equal(startWagerIssue(warzoneMatch()), null);
  assert.equal(startWagerIssue(warzoneMatch({ game_id: 'valorant' })), 'UNSUPPORTED_GAME');
  assert.equal(startWagerIssue(warzoneMatch({ twitch_stream_p1: null })), 'MISSING_STREAM');
});

test('builds per-player score reports and a dual-report confirmation', () => {
  const p1Report = buildScoreReportPayload(warzoneMatch(), P1, 15, 12);
  assert.deepEqual(p1Report, {
    player1_reported_winner: 'player1',
    player2_reported_winner: null,
    player1_reported_score: { kills: 15 },
    player2_reported_score: null,
    timeout_expired: false,
  });

  const p2Report = buildScoreReportPayload(warzoneMatch(), P2, 9, 14);
  assert.deepEqual(p2Report, {
    player1_reported_winner: null,
    player2_reported_winner: 'player1',
    player1_reported_score: null,
    player2_reported_score: { kills: 9 },
    timeout_expired: false,
  });

  assert.equal(buildScoreReportPayload(warzoneMatch(), 'outsider', 1, 2), null);
  assert.equal(buildScoreReportPayload(warzoneMatch({ game_id: 'mw4' }), P1, 1, 2), null);

  const confirmed = buildScoreConfirmPayload(warzoneMatch({ player1_score: 15, player2_score: 12 }));
  assert.deepEqual(confirmed, {
    player1_reported_winner: 'player1',
    player2_reported_winner: 'player1',
    player1_reported_score: { kills: 15 },
    player2_reported_score: { kills: 12 },
    timeout_expired: false,
  });
  assert.equal(buildScoreConfirmPayload(warzoneMatch({ player1_score: 10, player2_score: 10 })), null);
  assert.equal(buildScoreConfirmPayload(warzoneMatch({ player1_score: null, player2_score: 4 })), null);

  const roundConfirm = buildScoreConfirmPayload({
    id: MATCH_ID,
    game_id: 'r6siege',
    player1_score: 4,
    player2_score: 2,
  });
  assert.deepEqual(roundConfirm.player1_reported_score, { round_score: 4 });
  assert.equal(roundConfirm.player1_reported_winner, 'player1');
});

test('startAiMatchWorker posts /start-wager with auth headers and handles accepted, full and duplicate starts', async () => {
  const calls = [];
  const accepted = await startAiMatchWorker(warzoneMatch(), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: okFetch(calls),
  });
  assert.equal(accepted.status, 'started');
  assert.equal(accepted.ok, true);
  assert.equal(accepted.matchId, MATCH_ID);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/start-wager');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer session-token');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].body.match_id, MATCH_ID);
  assert.equal(calls[0].body.game, 'warzone');
  assert.equal(calls[0].body.player1_gamertag, 'Alpha#1234567');
  assert.equal(calls[0].body.player2_gamertag, 'Bravo#7654321');

  const full = await startAiMatchWorker(warzoneMatch(), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: async () => Response.json({ status: 'queue_full_manual_review', accepted: false, match_id: MATCH_ID }),
  });
  assert.equal(full.status, 'deferred');
  assert.equal(full.ok, true);

  const duplicate = await startAiMatchWorker(warzoneMatch(), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: async () => Response.json({ detail: { error: 'MATCH_ID_EXISTS' } }, { status: 409 }),
  });
  assert.equal(duplicate.status, 'already_started');
  assert.equal(duplicate.ok, true);

  const offline = await startAiMatchWorker(warzoneMatch(), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  assert.equal(offline.status, 'error');
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'NETWORK_ERROR');

  let unsupportedCalls = 0;
  const unsupported = await startAiMatchWorker(warzoneMatch({ game_id: 'mw4' }), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: async () => {
      unsupportedCalls += 1;
      return Response.json({});
    },
  });
  assert.equal(unsupported.status, 'skipped');
  assert.equal(unsupported.reason, 'UNSUPPORTED_GAME');
  assert.equal(unsupportedCalls, 0);

  let missingStreamCalls = 0;
  const missingStream = await startAiMatchWorker(warzoneMatch({ twitch_stream_p2: null }), {
    linkedGamertags: LINKED,
    authHeaders: async () => SIGNED_IN,
    fetchImpl: async () => {
      missingStreamCalls += 1;
      return Response.json({});
    },
  });
  assert.equal(missingStream.status, 'skipped');
  assert.equal(missingStream.reason, 'MISSING_STREAM');
  assert.equal(missingStreamCalls, 0);

  // Linked gamertags are loaded by username when not injected.
  const loadedFor = [];
  const loaded = await startAiMatchWorker(warzoneMatch(), {
    loadLinkedGamertags: async (match) => {
      loadedFor.push(match.id);
      return LINKED;
    },
    authHeaders: async () => SIGNED_IN,
    fetchImpl: okFetch(),
  });
  assert.equal(loaded.status, 'started');
  assert.deepEqual(loadedFor, [MATCH_ID]);
});

test('reportAiMatchScore and confirmAiMatchScore post /wager/{id}/submit-scores through the proxy', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return Response.json({ status: 'needs_admin_review', match_id: MATCH_ID });
  };
  const deps = {
    loadMatch: async () => warzoneMatch(),
    getUserId: async () => P1,
    authHeaders: async () => SIGNED_IN,
    fetchImpl,
  };
  const report = await reportAiMatchScore(MATCH_ID, 15, 12, deps);
  assert.equal(report.status, 'submitted');
  assert.equal(report.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `/wager/${MATCH_ID}/submit-scores`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].body.player1_reported_winner, 'player1');
  assert.deepEqual(calls[0].body.player1_reported_score, { kills: 15 });

  const confirm = await confirmAiMatchScore(MATCH_ID, {
    ...deps,
    loadMatch: async () => warzoneMatch({ player1_score: 15, player2_score: 12 }),
  });
  assert.equal(confirm.status, 'submitted');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, `/wager/${MATCH_ID}/submit-scores`);
  assert.equal(calls[1].body.player1_reported_winner, 'player1');
  assert.equal(calls[1].body.player2_reported_winner, 'player1');
  assert.deepEqual(calls[1].body.player1_reported_score, { kills: 15 });
  assert.deepEqual(calls[1].body.player2_reported_score, { kills: 12 });

  const skipped = await reportAiMatchScore(MATCH_ID, 1, 2, {
    ...deps,
    loadMatch: async () => null,
  });
  assert.equal(skipped.status, 'skipped');
  assert.equal(calls.length, 2);
});
