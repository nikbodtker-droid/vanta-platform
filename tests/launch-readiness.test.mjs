import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSET = /\.(jpe?g|png|webp|svg|gif|avif|css)$/i;
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
        const base = path.dirname(fileURLToPath(context.parentURL));
        for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
          const candidate = path.resolve(base, specifier + ext);
          if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      throw error;
    }
  },
  load(url, context, nextLoad) {
    if (url.startsWith('file:') && ASSET.test(url)) {
      return { format: 'module', source: 'export default "";', shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const seedMod = await import(pathToFileURL(path.join(ROOT, 'src/data/seed.ts')).href);
const checklist = await import(pathToFileURL(path.join(ROOT, 'src/lib/launchChecklist.ts')).href);
const receipts = await import(pathToFileURL(path.join(ROOT, 'src/lib/winReceipts.ts')).href);
const emergency = await import(pathToFileURL(path.join(ROOT, 'src/lib/emergency.ts')).href);
const staffOps = await import(pathToFileURL(path.join(ROOT, 'src/lib/staffOps.ts')).href);

const dbBase = seedMod.createSeedDatabase();
const winMatch = dbBase.matches.find((m) => m.id === 'm_win');

/* ------------------------------------------------------------------ */
/* 4-Step Launch Checklist                                            */
/* ------------------------------------------------------------------ */

test('launch checklist: 4 steps, step 1 auto-checked, deep links and dismissal', () => {
  const view = checklist.buildLaunchChecklist({
    account: true,
    twitchLinked: false,
    streamPassed: false,
    firstMatch: false,
    dismissedAt: null,
  });
  assert.equal(view.total, 4);
  assert.equal(view.doneCount, 1);
  assert.equal(view.allDone, false);
  assert.equal(view.steps[0].done, true);
  assert.equal(view.steps[1].to, '/profile#twitch-connect');
  assert.equal(view.steps[2].to, '/play#stream-test');
  assert.equal(view.steps[3].to, '/play?mode=challenge#h2h-match-setup');
  assert.equal(view.dismissed, false);

  const done = checklist.buildLaunchChecklist({
    account: true,
    twitchLinked: true,
    streamPassed: true,
    firstMatch: true,
    dismissedAt: 123,
  });
  assert.equal(done.doneCount, 4);
  assert.equal(done.allDone, true);
  assert.equal(done.dismissed, true);
});

test('launch checklist: demo seed auto-checks Twitch + first match; stream pass completes all 4', () => {
  const db = seedMod.createSeedDatabase();
  const before = checklist.demoLaunchChecklist(db);
  assert.equal(before.steps[0].done, true);
  assert.equal(before.steps[1].done, true);
  assert.equal(before.steps[2].done, false);
  assert.equal(before.steps[3].done, true);
  assert.equal(before.doneCount, 3);
  assert.equal(before.allDone, false);

  db.launchChecklist.streamTestPassedAt = Date.now();
  db.launchChecklist.streamTestLabel = '720p30 · VOD · Clips';
  const after = checklist.demoLaunchChecklist(db);
  assert.equal(after.doneCount, 4);
  assert.equal(after.allDone, true);
  assert.equal(after.streamTestLabel, '720p30 · VOD · Clips');
});

test('launch checklist: stream check qualifies only when passed + quality/VOD/Clips ready', () => {
  const make = (overrides = {}) => ({
    event: 'stream_self_test',
    passed: true,
    dry_run: true,
    self_test: true,
    sample_seconds: 5,
    escrow_impact: 'none',
    ready_count: 5,
    total_count: 5,
    channel: 'neonphantom',
    checked_at: new Date().toISOString(),
    failed_checks: [],
    skipped_checks: [],
    readiness: [
      { id: 'live', label: 'Live', ready: true, status: 'pass', code: null, message: null, data: {} },
      { id: 'quality', label: 'Quality', ready: true, status: 'pass', code: null, message: '720p30 · 60fps', data: {} },
      { id: 'vod', label: 'VOD', ready: true, status: 'pass', code: null, message: null, data: {} },
      { id: 'clips', label: 'Clips', ready: true, status: 'pass', code: null, message: null, data: {} },
      { id: 'hud', label: 'HUD', ready: true, status: 'pass', code: null, message: null, data: {} },
    ],
    ...overrides,
  });
  const pass = make();
  assert.equal(checklist.streamSelfTestQualifies(pass), true);
  assert.match(checklist.streamSelfTestLabel(pass), /720p30/);

  assert.equal(checklist.streamSelfTestQualifies(make({ passed: false })), false);
  const lowQuality = make();
  lowQuality.readiness[1].ready = false;
  assert.equal(checklist.streamSelfTestQualifies(lowQuality), false);
  const noClips = make();
  noClips.readiness[3].ready = false;
  assert.equal(checklist.streamSelfTestQualifies(noClips), false);
  assert.equal(checklist.streamSelfTestQualifies(null), false);
});

/* ------------------------------------------------------------------ */
/* Public Verified by VANTA AI Win Receipt                            */
/* ------------------------------------------------------------------ */

test('win receipt: demo win requires final settled cash win + closed 10-minute grace window', () => {
  const db = seedMod.createSeedDatabase();
  const match = db.matches.find((m) => m.id === 'm_win');
  assert.ok(match.settledAt > 0);
  const settled = match.settledAt;

  assert.equal(receipts.demoWinReceiptEligibility(db, 'm_win', settled + 1000).state, 'grace');
  assert.equal(
    receipts.demoWinReceiptEligibility(db, 'm_win', settled + receipts.RECEIPT_GRACE_WINDOW_MS - 1).state,
    'grace',
  );
  assert.equal(
    receipts.demoWinReceiptEligibility(db, 'm_win', settled + receipts.RECEIPT_GRACE_WINDOW_MS).state,
    'eligible',
  );
  assert.equal(receipts.buildDemoWinReceipt(db, 'm_win', settled + 1000), null);

  const receipt = receipts.buildDemoWinReceipt(db, 'm_win', settled + receipts.RECEIPT_GRACE_WINDOW_MS);
  assert.ok(receipt);
  assert.equal(receipt.matchType, 'H2H');
  assert.equal(receipt.matchId, 'm_win');
  assert.equal(receipt.winnerGamertag, db.profile.gamertag);
  assert.equal(receipt.netPayout, match.netPayout);
  assert.equal(receipt.aiConfidence, 0.986);
  assert.equal(receipt.creatorCode, 'NEONPHANTOM');
  assert.match(receipt.gameTitle, /EA SPORTS FC|FC/);
  assert.ok(receipt.winnerScore !== null && receipt.loserScore !== null);
  // Public-safe fields only: no email, wallet, payment destination or legal name.
  const serialized = JSON.stringify(receipt);
  assert.equal(serialized.includes(db.profile.email), false);
  assert.equal(serialized.includes('alex.morgan@example.com'), false);
  assert.equal(serialized.includes('legalName'), false);
});

test('win receipt: loss, free match, open dispute, void refund and overturn all invalidate', () => {
  const now = Date.now() + 24 * 60 * 60 * 1000;
  const lossDb = seedMod.createSeedDatabase();
  assert.equal(receipts.demoWinReceiptEligibility(lossDb, 'm_loss', now).state, 'unavailable');
  assert.equal(receipts.buildDemoWinReceipt(lossDb, 'm_loss', now), null);

  const freeDb = seedMod.createSeedDatabase();
  freeDb.matches.find((m) => m.id === 'm_win').entryFee = 0;
  assert.equal(receipts.demoWinReceiptEligibility(freeDb, 'm_win', now).state, 'unavailable');

  const voidDb = seedMod.createSeedDatabase();
  voidDb.matches.find((m) => m.id === 'm_win').status = 'voided';
  assert.equal(receipts.demoWinReceiptEligibility(voidDb, 'm_win', now).state, 'unavailable');

  const disputeDb = seedMod.createSeedDatabase();
  const template = disputeDb.disputes[0] ?? {
    id: 'dsp_test',
    matchId: 'm_win',
    game: 'fifa',
    format: '1v1',
    entryFee: 25,
    pot: 50,
    playerA: { id: 'u_you', username: 'NeonPhantom', gamertag: 'NeonPhantom' },
    playerB: { id: 'p_nova', username: 'NovaClutch', gamertag: 'NovaClutch' },
    reason: 'Score dispute',
    details: 'Test',
    vodUrl: '',
    vodTimestamp: '',
    evidenceFiles: [],
    status: 'open',
    flags: [],
    messages: [],
    openedAt: Date.now(),
  };
  disputeDb.disputes = [
    { ...template, id: 'dsp_test_open', matchId: 'm_win', status: 'open', resolution: null },
  ];
  const openReceipt = receipts.buildDemoWinReceipt(disputeDb, 'm_win', now);
  // An open dispute on a still-completed match must not produce a receipt.
  assert.equal(openReceipt, null);

  const overturnedDb = seedMod.createSeedDatabase();
  overturnedDb.disputes = [
    { ...template, id: 'dsp_test_void', matchId: 'm_win', status: 'voided', resolution: 'void_refund' },
  ];
  assert.equal(receipts.demoWinReceiptEligibility(overturnedDb, 'm_win', now).state, 'unavailable');
  assert.equal(receipts.buildDemoWinReceipt(overturnedDb, 'm_win', now), null);

  const resolvedDb = seedMod.createSeedDatabase();
  resolvedDb.disputes = [
    { ...template, id: 'dsp_test_upheld', matchId: 'm_win', status: 'resolved', resolution: 'award_a' },
  ];
  assert.equal(receipts.demoWinReceiptEligibility(resolvedDb, 'm_win', now).state, 'eligible');
});

test('win receipt: creator CTA falls back to the active creator who referred the winner', () => {
  const db = seedMod.createSeedDatabase();
  const program = db.creatorProgram;
  const ownPartner = program.partners.find((p) => p.userId === db.profile.id);
  const referralTemplate = program.referrals[0];
  assert.ok(ownPartner && referralTemplate);
  const referrerPartner = { ...ownPartner, userId: 'p_referrer_test', username: 'ReferrerPro', code: 'REFERRERCODE', status: 'active' };
  db.creatorProgram = {
    ...program,
    partners: [...program.partners.filter((p) => p.userId !== db.profile.id), referrerPartner],
    referrals: [
      ...program.referrals,
      {
        ...referralTemplate,
        id: 'cref_test_referrer',
        creatorUserId: 'p_referrer_test',
        referredUserId: db.profile.id,
        username: db.profile.username,
      },
    ],
  };
  const receipt = receipts.buildDemoWinReceipt(db, 'm_win', db.matches.find((m) => m.id === 'm_win').settledAt + 11 * 60 * 1000);
  assert.ok(receipt);
  assert.equal(receipt.creatorCode, 'REFERRERCODE');

  // Paused partner code is never shown.
  db.creatorProgram.partners = db.creatorProgram.partners.map((p) =>
    p.userId === 'p_referrer_test' ? { ...p, status: 'paused' } : p,
  );
  const pausedReceipt = receipts.buildDemoWinReceipt(db, 'm_win', db.matches.find((m) => m.id === 'm_win').settledAt + 11 * 60 * 1000);
  assert.equal(pausedReceipt.creatorCode, null);
});

test('win receipt: demo tournament receipt enforces champion, grace and open/voided/overturned dispute guards', () => {
  const now = Date.now();
  const settled = now - 20 * 60 * 1000;
  const makeDb = () => {
    const db = seedMod.createSeedDatabase();
    const template = db.tournaments[0];
    const tournament = {
      ...template,
      id: 't_test',
      title: 'Launch Cup',
      status: 'completed',
      entryFee: 25,
      champion: db.profile.username,
      payouts: [
        { place: 1, username: db.profile.username, isUser: true, amount: 180, bucket: 'available_cash', paidAt: settled },
      ],
      bracket: [
        {
          id: 'bm_final',
          round: 1,
          label: 'Final',
          status: 'completed',
          playerA: db.profile.username,
          playerB: 'RivalPro',
          playerAIsUser: true,
          playerBIsUser: false,
          winner: db.profile.username,
          playerAScore: 3,
          playerBScore: 1,
        },
      ],
    };
    db.tournaments = [...db.tournaments, tournament];
    return db;
  };
  const db = makeDb();
  const key = 'tour:t_test';
  assert.equal(receipts.demoWinReceiptEligibility(db, key, settled + 1000).state, 'grace');
  assert.equal(
    receipts.demoWinReceiptEligibility(db, key, settled + receipts.RECEIPT_GRACE_WINDOW_MS).state,
    'eligible',
  );
  const receipt = receipts.buildDemoWinReceipt(db, key, settled + receipts.RECEIPT_GRACE_WINDOW_MS);
  assert.ok(receipt);
  assert.equal(receipt.matchType, 'TOURNAMENT');
  assert.equal(receipt.matchId, 'bm_final');
  assert.equal(receipt.winnerScore, 3);
  assert.equal(receipt.loserScore, 1);
  assert.equal(receipt.netPayout, 180);
  assert.equal(receipt.settledAt, settled);
  assert.equal(receipts.buildDemoWinReceipt(db, key, settled + 1000), null);

  for (const [status, resolution] of [
    ['open', null],
    ['escalated', null],
    ['voided', 'void_refund'],
  ]) {
    const disputed = makeDb();
    const template = disputed.disputes[0];
    assert.ok(template);
    disputed.disputes = [
      { ...template, id: `dsp_tour_${status}`, matchId: null, tournamentId: 't_test', bracketMatchId: 'bm_final', status, resolution },
    ];
    assert.equal(
      receipts.demoWinReceiptEligibility(disputed, key, settled + receipts.RECEIPT_GRACE_WINDOW_MS).state,
      'unavailable',
    );
    assert.equal(receipts.buildDemoWinReceipt(disputed, key, settled + receipts.RECEIPT_GRACE_WINDOW_MS), null);
  }

  const resolved = makeDb();
  const template = resolved.disputes[0];
  resolved.disputes = [
    { ...template, id: 'dsp_tour_upheld', matchId: null, tournamentId: 't_test', bracketMatchId: 'bm_final', status: 'resolved', resolution: 'award_a' },
  ];
  assert.equal(
    receipts.demoWinReceiptEligibility(resolved, key, settled + receipts.RECEIPT_GRACE_WINDOW_MS).state,
    'eligible',
  );
});

test('win receipt: share helpers expose only public text and encode route keys', () => {
  const db = seedMod.createSeedDatabase();
  const receipt = receipts.buildDemoWinReceipt(
    db,
    'm_win',
    db.matches.find((m) => m.id === 'm_win').settledAt + 12 * 60 * 1000,
  );
  const url = receipts.receiptShareUrl(receipt.receiptKey, 'https://vanta.gg');
  assert.equal(url, 'https://vanta.gg/receipt/m_win');
  assert.equal(receipts.receiptShareUrl('tour:t1:m2', 'https://vanta.gg'), 'https://vanta.gg/receipt/tour%3At1%3Am2');
  assert.equal(
    receipts.receiptShareUrl('m_win', 'https://vanta.gg', true),
    'https://vanta.gg/receipt/m_win?demo=1',
  );
  assert.match(receipts.receiptShareText(receipt, 'https://vanta.gg', true), /https:\/\/vanta\.gg\/receipt\/m_win\?demo=1/);
  const text = receipts.receiptShareText(receipt, 'https://vanta.gg');
  assert.match(text, /98\.6% Optical Consensus/);
  assert.match(text, /Join VANTA with code NEONPHANTOM/);
  assert.match(text, /https:\/\/vanta\.gg\/receipt\/m_win/);
  assert.equal(text.includes(db.profile.email), false);
  assert.equal(receipts.receiptConfidenceLabel(0.986), '98.6% Optical Consensus');
  assert.equal(receipts.receiptFinalScore(receipt), `${receipt.winnerScore} – ${receipt.loserScore}`);
});

test('win receipt: live history gate mirrors settled status, cash, grace window and overturn guard', () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const base = {
    id: 's1',
    match_id: 'm1',
    match_type: 'H2H',
    tournament_id: null,
    tournament_match_id: null,
    result: 'WIN',
    status: 'COMPLETED',
    entry_fee: 25,
    payout: 45,
    resolution_rule: 'TWO_OF_THREE_AI',
    completed_at: '2026-12-26T11:45:00.000Z',
    occurred_at: '2026-12-26T11:45:00.000Z',
  };
  const eligible = receipts.liveHistoryReceiptEligibility(base, now);
  assert.equal(eligible.state, 'eligible');
  assert.equal(eligible.key, 'm1');

  const grace = receipts.liveHistoryReceiptEligibility(
    { ...base, completed_at: '2026-12-26T11:55:00.000Z' },
    now,
  );
  assert.equal(grace.state, 'grace');
  assert.equal(grace.eligibleAt, Date.parse('2026-12-26T12:05:00.000Z'));

  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, result: 'LOSS' }, now).state, 'unavailable');
  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, status: 'DISPUTED' }, now).state, 'unavailable');
  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, status: 'VOIDED', result: 'VOID' }, now).state, 'unavailable');
  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, resolution_rule: 'VOID' }, now).state, 'unavailable');
  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, entry_fee: 0 }, now).state, 'unavailable');
  assert.equal(receipts.liveHistoryReceiptEligibility({ ...base, payout: 0 }, now).state, 'unavailable');

  const tour = receipts.liveHistoryReceiptEligibility(
    {
      ...base,
      match_type: 'TOURNAMENT',
      tournament_id: 't1',
      tournament_match_id: 'bm9',
      match_id: 'bm9',
    },
    now,
  );
  assert.equal(tour.state, 'eligible');
  assert.equal(tour.key, 'tour:t1:bm9');
});

test('win receipt: live RPC payload maps to the shared public receipt shape', () => {
  const mapped = receipts.mapLiveWinReceipt({
    receipt_key: 'abc',
    match_id: 'abc',
    match_type: 'TOURNAMENT',
    game_title: 'Fortnite',
    format_label: 'Zero Build Open',
    score_label: 'Eliminations',
    winner_gamertag: 'NeonPhantom',
    winner_score: 24,
    loser_score: 17,
    net_payout: 180,
    settled_at: '2026-12-26T11:00:00.000Z',
    ai_confidence: 0.986,
    creator_code: 'NEONPHANTOM',
  });
  assert.equal(mapped.matchType, 'TOURNAMENT');
  assert.equal(mapped.winnerScore, 24);
  assert.equal(mapped.netPayout, 180);
  assert.equal(mapped.aiConfidence, 0.986);
  assert.equal(mapped.creatorCode, 'NEONPHANTOM');
  assert.equal(mapped.settledAt, Date.parse('2026-12-26T11:00:00.000Z'));
  assert.equal(receipts.mapLiveWinReceipt(null), null);
  assert.equal(receipts.mapLiveWinReceipt({ receipt_key: '' }), null);
});

/* ------------------------------------------------------------------ */
/* Owner-only Emergency Circuit Breakers                              */
/* ------------------------------------------------------------------ */

test('emergency helpers: pauseEntries blocks cash-backed entries but allows free and Play-Credit-covered entries', () => {
  const controls = { ...emergency.EMPTY_EMERGENCY_CONTROLS, pauseEntries: true };
  assert.equal(emergency.entryBreakerBlocks(controls, 25, 0), true);
  assert.equal(emergency.entryBreakerBlocks(controls, 25, 24.99), true);
  assert.equal(emergency.entryBreakerBlocks(controls, 25, 25), false);
  assert.equal(emergency.entryBreakerBlocks(controls, 0, 0), false);
  assert.equal(emergency.entryBreakerBlocks({ ...controls, pauseEntries: false }, 25, 0), false);
  assert.equal(emergency.activeCircuitBreakers(controls).length, 1);
  assert.equal(emergency.hasActiveCircuitBreaker(controls), true);
  assert.match(emergency.breakerNotice(controls, 'pauseEntries'), /paused/i);

  const withCustom = { ...controls, message: 'Owner maintenance window' };
  assert.equal(emergency.breakerNotice(withCustom, 'pauseEntries'), 'Owner maintenance window');
  assert.equal(emergency.breakerNotice(withCustom, 'pauseDeposits'), 'Owner maintenance window');
  assert.equal(emergency.depositPausedNotice({ ...controls, pauseDeposits: true })?.includes('deposits'), true);
  assert.equal(
    emergency.withdrawalReleasePausedNotice({ ...controls, pauseWithdrawals: true })?.includes('Withdrawal'),
    true,
  );
  assert.equal(emergency.depositPausedNotice({ ...controls, pauseDeposits: false }), null);
});

test('emergency: seed defaults are all OFF and legacy settings normalize safely', () => {
  const db = seedMod.createSeedDatabase();
  assert.equal(db.settings.emergency.pauseEntries, false);
  assert.equal(db.settings.emergency.pauseDeposits, false);
  assert.equal(db.settings.emergency.pauseWithdrawals, false);
  assert.equal(db.settings.emergency.message, '');
  const legacy = emergency.emergencyControlsOf({ emergency: undefined });
  assert.equal(legacy.pauseEntries, false);
  assert.equal(legacy.message, '');
  assert.equal(emergency.normalizeEmergencyControls({ pauseDeposits: true, message: 'x'.repeat(400) }).message.length, 280);
});

test('emergency kill-switches: strictly Owner-only with required reason and immutable audit rows', () => {
  for (const role of ['player', 'support', 'hr', 'manager']) {
    const db = { ...seedMod.createSeedDatabase(), viewRole: role };
    const denied = staffOps.opSetCircuitBreaker(db, 'pauseDeposits', true, '', 'Incident 4821');
    assert.equal(denied.ok, false, `${role} must not toggle breakers`);
    assert.match(denied.error ?? '', /Owner access required/i);
    assert.equal(db.auditLogs.length, seedMod.createSeedDatabase().auditLogs.length);
  }

  const ownerBase = { ...seedMod.createSeedDatabase(), viewRole: 'owner' };
  const beforeLogs = ownerBase.auditLogs.length;

  const shortReason = staffOps.opSetCircuitBreaker(ownerBase, 'pauseDeposits', true, '', 'no');
  assert.equal(shortReason.ok, false);
  assert.match(shortReason.error ?? '', /reason/i);

  const invalidKey = staffOps.opSetCircuitBreaker(ownerBase, 'pauseEverything', true, '', 'Incident 4821');
  assert.equal(invalidKey.ok, false);

  const on = staffOps.opSetCircuitBreaker(ownerBase, 'pauseDeposits', true, 'Deposit processor outage', 'Incident 4821');
  assert.equal(on.ok, true, on.error);
  assert.equal(on.next.settings.emergency.pauseDeposits, true);
  assert.equal(on.next.settings.emergency.message, 'Deposit processor outage');
  assert.equal(on.next.auditLogs.length, beforeLogs + 1);
  const onLog = on.next.auditLogs[0];
  assert.equal(onLog.actionType, 'platform.circuit_breaker');
  assert.equal(onLog.targetId, 'pauseDeposits');
  assert.equal(onLog.actorRole, 'owner');
  assert.ok(onLog.actorName.length > 0);
  assert.equal(onLog.reason, 'Incident 4821');
  assert.ok(onLog.createdAt > 0);
  assert.equal(onLog.afterState.pauseDeposits, true);

  // Toggling OFF creates a second immutable audit row; other breakers stay independent.
  const off = staffOps.opSetCircuitBreaker(on.next, 'pauseDeposits', false, '', 'Processor recovered');
  assert.equal(off.ok, true, off.error);
  assert.equal(off.next.settings.emergency.pauseDeposits, false);
  assert.equal(off.next.settings.emergency.pauseEntries, false);
  assert.equal(off.next.settings.emergency.pauseWithdrawals, false);
  assert.equal(off.next.auditLogs.length, beforeLogs + 2);
  assert.equal(off.next.auditLogs[0].afterState.pauseDeposits, false);
  assert.notEqual(off.next.auditLogs[0].id, onLog.id);

  // Independent breakers: turning on entries does not affect the other two.
  const entries = staffOps.opSetCircuitBreaker(off.next, 'pauseEntries', true, '', 'Finals maintenance');
  assert.equal(entries.ok, true);
  assert.equal(entries.next.settings.emergency.pauseEntries, true);
  assert.equal(entries.next.settings.emergency.pauseDeposits, false);
  assert.equal(entries.next.settings.emergency.pauseWithdrawals, false);

  // Custom status message requires Owner + reason and is audited.
  const msgDenied = staffOps.opUpdateEmergencyMessage(seedMod.createSeedDatabase(), 'Hello', 'My reason');
  assert.equal(msgDenied.ok, false);
  const msg = staffOps.opUpdateEmergencyMessage(entries.next, 'Back at 6 PM ET', 'Scheduled maintenance');
  assert.equal(msg.ok, true, msg.error);
  assert.equal(msg.next.settings.emergency.message, 'Back at 6 PM ET');
  assert.equal(msg.next.auditLogs[0].actionType, 'platform.circuit_message');
  assert.equal(msg.next.auditLogs[0].reason, 'Scheduled maintenance');
});

test('emergency kill-switch: saving fee settings never overwrites emergency controls', () => {
  const ownerBase = { ...seedMod.createSeedDatabase(), viewRole: 'owner' };
  const toggled = staffOps.opSetCircuitBreaker(ownerBase, 'pauseWithdrawals', true, 'Release freeze', 'Owner hold');
  assert.equal(toggled.ok, true);
  const nextFees = { ...toggled.next.settings, h2hFeePct: toggled.next.settings.h2hFeePct };
  const saved = staffOps.opSaveSettings(toggled.next, nextFees, 'No fee change test');
  // No fee changes -> rejected, but emergency must still be intact on the source DB.
  assert.equal(saved.ok, false);
  assert.equal(toggled.next.settings.emergency.pauseWithdrawals, true);

  const changed = staffOps.opSaveSettings(
    toggled.next,
    { ...toggled.next.settings, minDeposit: toggled.next.settings.minDeposit + 1 },
    'Raise minimum deposit',
  );
  assert.equal(changed.ok, true, changed.error);
  assert.equal(changed.next.settings.emergency.pauseWithdrawals, true);
  assert.equal(changed.next.settings.emergency.message, 'Release freeze');
});

test('emergency kill-switch: withdrawal Approve / Mark Paid blocked while pauseWithdrawals is ON', () => {
  const seedDb = seedMod.createSeedDatabase();
  const template = seedDb.withdrawals[0];
  const pending = { ...template, id: 'wd_test_pending', status: 'Pending Review', paidAt: null, reviewedAt: null };
  const ownerBase = { ...seedDb, viewRole: 'owner', withdrawals: [pending, ...seedDb.withdrawals] };
  const paused = staffOps.opSetCircuitBreaker(ownerBase, 'pauseWithdrawals', true, '', 'Payout provider incident');
  assert.equal(paused.ok, true);

  const approve = staffOps.opReviewWithdrawal(paused.next, pending.id, 'approve', 'Attempt during pause');
  assert.equal(approve.ok, false);
  assert.match(approve.error ?? '', /WITHDRAWAL_RELEASES_PAUSED/);
  assert.equal(paused.next.withdrawals.find((w) => w.id === pending.id).status, 'Pending Review');

  // Once the Owner turns the breaker OFF, the same approval is no longer blocked by the pause.
  const resumed = staffOps.opSetCircuitBreaker(paused.next, 'pauseWithdrawals', false, '', 'Provider recovered');
  assert.equal(resumed.ok, true);
  const approveAfter = staffOps.opReviewWithdrawal(resumed.next, pending.id, 'approve', 'Provider recovered');
  assert.notEqual(approveAfter.error?.includes('WITHDRAWAL_RELEASES_PAUSED'), true);

  // Mark Paid on an Approved request is also locked while paused.
  const approved = { ...pending, id: 'wd_test_approved', status: 'Approved' };
  const pausedAgain = staffOps.opSetCircuitBreaker(
    { ...seedDb, viewRole: 'owner', withdrawals: [approved, ...seedDb.withdrawals] },
    'pauseWithdrawals',
    true,
    '',
    'Second hold',
  );
  assert.equal(pausedAgain.ok, true);
  const markPaid = staffOps.opReviewWithdrawal(pausedAgain.next, approved.id, 'mark_paid', 'Attempt release during pause', {
    rail: 'PayPal',
    reference: 'PAYPAL-TEST-1234',
  });
  assert.equal(markPaid.ok, false);
  assert.match(markPaid.error ?? '', /WITHDRAWAL_RELEASES_PAUSED/);

  // Turning ON entries or deposits does not lock withdrawals.
  const other = staffOps.opSetCircuitBreaker(ownerBase, 'pauseEntries', true, '', 'Entry maintenance');
  assert.equal(other.ok, true);
  const approveWhileEntriesPaused = staffOps.opReviewWithdrawal(
    other.next,
    pending.id,
    'approve',
    'Entry pause only',
  );
  assert.notEqual(approveWhileEntriesPaused.error?.includes('WITHDRAWAL_RELEASES_PAUSED'), true);
});
