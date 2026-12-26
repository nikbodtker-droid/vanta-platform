import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The tournament engine is TypeScript in src/. Node strips the types; these hooks
// resolve Vite-style extensionless imports and stub image imports so the real
// engine and seed data can run in a Node test.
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

const engine = await import(pathToFileURL(path.join(ROOT, 'src/lib/tournamentEngine.ts')).href);
const duoLib = await import(pathToFileURL(path.join(ROOT, 'src/lib/tournamentDuo.ts')).href);
const teamLib = await import(pathToFileURL(path.join(ROOT, 'src/lib/teamMatch.ts')).href);
const seed = await import(pathToFileURL(path.join(ROOT, 'src/data/seed.ts')).href);

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const ENTRY_FEE = 15;
const TEAMMATE = seed.findPlayer('p_shadow');
const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * A scheduled 2v2 tournament with a 2-team field: one locked duo (the user as
 * Captain) and one opponent team. Capacity is 2, so the entry breakdown shown
 * when the team locked (opponent + your team) equals the real field at launch.
 */
function makeDuoTournament({ paymentMode, sharePct = 0, accepted = true }) {
  const db = seed.createSeedDatabase(NOW);
  const base = db.tournaments.find((item) => item.id === 't-firestorm-duo');
  assert.ok(base, 'seed duo tournament exists');
  const opponent = base.registeredPlayers.find((player) => !player.isUser);
  assert.ok(opponent, 'seed duo tournament has an opponent team');
  const teamName = duoLib.duoTeamName(db.profile.username, TEAMMATE.username);
  const duoRow = {
    playerId: TEAMMATE.id,
    username: teamName,
    sr: Math.round((db.profile.sr + TEAMMATE.sr) / 2),
    wins: db.profile.wins + TEAMMATE.wins,
    losses: db.profile.losses + TEAMMATE.losses,
    isUser: true,
    joinedAt: NOW - 60 * 60_000,
    spend: null,
    cashback: 0,
    cashbackBucket: null,
    duo: {
      inviteId: 'duo_test_locked',
      captainId: db.profile.id,
      captainUsername: db.profile.username,
      teammateId: TEAMMATE.id,
      teammateUsername: TEAMMATE.username,
      paymentMode,
      spot: 2,
      teammatePaid: paymentMode === 'split_entry' ? round2(ENTRY_FEE / 2) : 0,
      teammateSharePct: paymentMode === 'split_entry' ? 50 : sharePct,
      captainSharePct: paymentMode === 'split_entry' ? 50 : round2(100 - sharePct),
      payoutTermsAcceptedAt: paymentMode === 'captain_covers' ? (accepted ? NOW - 30 * 60_000 : null) : null,
    },
  };
  const tournament = {
    ...base,
    id: `t-test-duo-${paymentMode}`,
    title: 'Test Duo Event',
    entryFee: ENTRY_FEE,
    capacity: 2,
    prizePoolMode: 'dynamic',
    guaranteedPrizePool: null,
    prizeSplit: [0.5, 0.3, 0.2],
    startsAt: NOW - 60_000,
    status: 'scheduled',
    registeredPlayers: [opponent, duoRow],
    bracket: [],
    payouts: [],
    bracketLockedAt: null,
    champion: null,
    runnerUp: null,
    thirdPlace: null,
  };
  return {
    db: { ...db, tournaments: db.tournaments.map((item) => (item.id === base.id ? tournament : item)) },
    tournament,
    teamName,
  };
}

/** Launch the scheduled bracket, play the user's final, and settle it. */
function playTournament(db, tournamentId, { win }) {
  const launched = engine.tickTournaments(db, NOW);
  let work = launched.db;
  const live = work.tournaments.find((item) => item.id === tournamentId);
  assert.equal(live.status, 'live');
  const match = live.bracket.find((item) => item.playerAIsUser || item.playerBIsUser);
  assert.ok(match, 'user duo plays the final');
  const reported = engine.reportBracketScore(
    work,
    tournamentId,
    match.id,
    win ? 31 : 24,
    win ? 24 : 31,
    NOW + 1_000,
  );
  assert.equal(reported.ok, true);
  work = reported.db;
  const confirmed = engine.simulateOpponentBracketConfirm(work, tournamentId, match.id, NOW + 2_000);
  assert.equal(confirmed.ok, true);
  return {
    db: confirmed.db,
    events: [...launched.events, ...(reported.events ?? []), ...(confirmed.events ?? [])],
  };
}

test('locked Single Payer duo: champion prize pays the teammate their accepted share and the Captain the rest', () => {
  const { db, tournament, teamName } = makeDuoTournament({ paymentMode: 'captain_covers', sharePct: 25 });

  // Terms shown at entry: 2 teams × $15 = $30 prize pool, $3 fee, $27 net pool, $13.50 champion prize.
  const breakdown = duoLib.duoTournamentBreakdown(tournament, db.settings);
  assert.equal(breakdown.teams, 2);
  assert.equal(breakdown.totalPot, 30);
  assert.equal(breakdown.fee, 3);
  assert.equal(breakdown.netPrizePool, 27);
  assert.equal(breakdown.championPrize, 13.5);
  const termsSplit = teamLib.teamPayoutSplit(breakdown.championPrize, 25);
  assert.deepEqual(
    [termsSplit.captainSharePct, termsSplit.teammateSharePct, termsSplit.captainPayout, termsSplit.teammatePayout],
    [75, 25, 10.12, 3.38],
  );
  const terms = duoLib.duoTournamentTermsSentence(25, termsSplit.teammatePayout);
  assert.match(terms, /25% \(\$3\.38\)/);
  const teammateCopy = duoLib.duoTournamentTeammateCopy(breakdown, {
    captainUsername: db.profile.username,
    paymentMode: 'captain_covers',
    teammateSharePct: 25,
    teammatePayout: termsSplit.teammatePayout,
  });
  assert.match(teammateCopy, /your 25% share is \$3\.38/);
  assert.match(teammateCopy, /Any prize your team wins is split the same way\./);
  const captainCopy = duoLib.duoTournamentCopy(breakdown, 'captain_covers');
  assert.match(captainCopy, /Any prize your team wins is split the same way\./);

  const captainBefore = db.wallet.available;
  const teammateBefore = teamLib.teammateWalletInfo(db, TEAMMATE).balance;

  const { db: after, events } = playTournament(db, tournament.id, { win: true });
  const done = after.tournaments.find((item) => item.id === tournament.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.champion, teamName);

  // Captain = 75% ($10.12) to Available Cash; teammate = 25% ($3.38) to the teammate wallet.
  assert.equal(after.wallet.available, round2(captainBefore + 10.12));
  assert.equal(teamLib.teammateWalletInfo(after, TEAMMATE).balance, round2(teammateBefore + 3.38));

  const payout = done.payouts[0];
  assert.equal(payout.place, 1);
  assert.equal(payout.username, teamName);
  assert.equal(payout.amount, 13.5);
  assert.equal(payout.isUser, true);
  assert.deepEqual(payout.split, {
    captainId: db.profile.id,
    captainUsername: db.profile.username,
    captainSharePct: 75,
    captainAmount: 10.12,
    teammateId: TEAMMATE.id,
    teammateUsername: TEAMMATE.username,
    teammateSharePct: 25,
    teammateAmount: 3.38,
  });
  // Settlement matches the exact amounts shown at entry.
  assert.equal(payout.split.captainAmount, termsSplit.captainPayout);
  assert.equal(payout.split.teammateAmount, termsSplit.teammatePayout);

  // Ledger rows: Captain share lands in Available Cash, teammate share is a teammate-wallet row.
  const captainTx = after.transactions.find((tx) => tx.id === payout.txId);
  assert.ok(captainTx);
  assert.equal(captainTx.type, 'winnings');
  assert.equal(captainTx.amount, 10.12);
  assert.equal(captainTx.bucket, 'available_cash');
  assert.equal(captainTx.playerId, undefined);
  assert.equal(captainTx.reference, tournament.id);
  const teammateTx = after.transactions.find((tx) => tx.id === payout.teammateTxId);
  assert.ok(teammateTx);
  assert.equal(teammateTx.type, 'winnings');
  assert.equal(teammateTx.amount, 3.38);
  assert.equal(teammateTx.playerId, TEAMMATE.id);
  assert.equal(teammateTx.reference, tournament.id);

  const released = events.find((ev) => ev.type === 'rewards_released');
  assert.ok(released);
  assert.match(released.note, /\$10\.12 Captain share \(75%\) added to Available Cash/);
  assert.match(released.note, /\$3\.38 teammate share \(25%\) added to ShadowStriker's wallet/);
});

test('locked Split Entry duo: champion prize is split 50/50 after the platform fee', () => {
  const { db, tournament, teamName } = makeDuoTournament({ paymentMode: 'split_entry' });
  const splitCopy = duoLib.duoTournamentCopy(duoLib.duoTournamentBreakdown(tournament, db.settings), 'split_entry');
  assert.match(splitCopy, /Any prize your team wins is split 50\/50 the same way\./);
  const captainBefore = db.wallet.available;
  const teammateBefore = teamLib.teammateWalletInfo(db, TEAMMATE).balance;

  const { db: after } = playTournament(db, tournament.id, { win: true });
  const done = after.tournaments.find((item) => item.id === tournament.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.champion, teamName);

  // $13.50 champion prize -> $6.75 each. The demo captain is also ShadowStriker's
  // Creator Partner, so 2% of the teammate's paid $7.50 split entry ($0.15) is
  // credited to Available Cash at settlement alongside the champion prize.
  assert.equal(after.wallet.available, round2(captainBefore + 6.75 + 0.15));
  assert.equal(teamLib.teammateWalletInfo(after, TEAMMATE).balance, round2(teammateBefore + 6.75));
  const payout = done.payouts[0];
  assert.equal(payout.split.teammateSharePct, 50);
  assert.equal(payout.split.captainSharePct, 50);
  assert.equal(payout.split.teammateAmount, 6.75);
  assert.equal(payout.split.captainAmount, 6.75);
});

test('locked duo runner-up prize follows the same accepted split', () => {
  const { db, tournament, teamName } = makeDuoTournament({ paymentMode: 'captain_covers', sharePct: 25 });
  const captainBefore = db.wallet.available;
  const teammateBefore = teamLib.teammateWalletInfo(db, TEAMMATE).balance;

  const { db: after } = playTournament(db, tournament.id, { win: false });
  const done = after.tournaments.find((item) => item.id === tournament.id);
  assert.equal(done.status, 'completed');
  assert.notEqual(done.champion, teamName);

  // 2nd-place prize = 30% of the $27 net pool = $8.10 -> teammate 25% = $2.03 (rounded), Captain $6.07.
  const userPayout = done.payouts.find((payout) => payout.username === teamName);
  assert.ok(userPayout);
  assert.equal(userPayout.place, 2);
  assert.equal(userPayout.amount, 8.1);
  assert.equal(userPayout.split.teammateAmount, 2.03);
  assert.equal(userPayout.split.captainAmount, 6.07);
  assert.equal(round2(userPayout.split.teammateAmount + userPayout.split.captainAmount), 8.1);
  assert.equal(after.wallet.available, round2(captainBefore + 6.07));
  assert.equal(teamLib.teammateWalletInfo(after, TEAMMATE).balance, round2(teammateBefore + 2.03));
});

test('Single Payer duo without accepted prize terms does not split the prize', () => {
  const { db, tournament, teamName } = makeDuoTournament({
    paymentMode: 'captain_covers',
    sharePct: 25,
    accepted: false,
  });
  const captainBefore = db.wallet.available;
  const teammateBefore = teamLib.teammateWalletInfo(db, TEAMMATE).balance;

  const { db: after } = playTournament(db, tournament.id, { win: true });
  const done = after.tournaments.find((item) => item.id === tournament.id);
  const payout = done.payouts.find((item) => item.username === teamName);
  assert.equal(payout.amount, 13.5);
  assert.equal(payout.split, undefined);
  assert.equal(payout.teammateTxId, null);
  assert.equal(after.wallet.available, round2(captainBefore + 13.5));
  assert.equal(teamLib.teammateWalletInfo(after, TEAMMATE).balance, teammateBefore);
});
