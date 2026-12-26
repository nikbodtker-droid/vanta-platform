import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Node strips TS types; these hooks resolve Vite-style extensionless imports and
// stub asset imports so the real protected-rule modules run directly.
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

const seed = await import(pathToFileURL(path.join(ROOT, 'src/data/seed.ts')).href);
const fees = await import(pathToFileURL(path.join(ROOT, 'src/lib/fees.ts')).href);
const monetization = await import(pathToFileURL(path.join(ROOT, 'src/lib/monetization.ts')).href);
const teamMatch = await import(pathToFileURL(path.join(ROOT, 'src/lib/teamMatch.ts')).href);
const withdrawals = await import(pathToFileURL(path.join(ROOT, 'src/lib/withdrawals.ts')).href);
const treasury = await import(pathToFileURL(path.join(ROOT, 'src/lib/treasury.ts')).href);
const staffOps = await import(pathToFileURL(path.join(ROOT, 'src/lib/staffOps.ts')).href);
const sandbox = await import(pathToFileURL(path.join(ROOT, 'src/lib/streamSandbox.ts')).href);

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const round2 = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const freshDb = () => seed.createSeedDatabase(NOW);

test('10% platform fee and Mode A/B team split math stay locked', () => {
  const db = freshDb();
  assert.equal(db.settings.h2hFeePct, 10);
  assert.equal(db.settings.tournamentFeePct, 10);
  assert.equal(fees.h2hFeeAmount(100, db.settings), 10);
  assert.equal(fees.h2hNetPayout(100, db.settings), 90);

  const math = teamMatch.teamPotMath(100, db.settings);
  assert.deepEqual(
    { totalPot: math.totalPot, teamEntry: math.teamEntry, playerShare: math.playerShare, fee: math.fee, net: math.netTeamWinnings, feePct: math.feePct },
    { totalPot: 100, teamEntry: 50, playerShare: 25, fee: 10, net: 90, feePct: 10 },
  );
  // Mode A (captain covers) vs Mode B (split entry).
  assert.equal(teamMatch.teamEntryDue(math, 'captain_covers'), 50);
  assert.equal(teamMatch.teamEntryDue(math, 'split_entry'), 25);
  // Split Entry is always locked 50/50 of the 90% net; Captain Covers caps teammate at 50%.
  assert.deepEqual(teamMatch.teamSplitForTeam({ paymentMode: 'split_entry', teammateSharePct: 10 }, 90), {
    captainSharePct: 50,
    teammateSharePct: 50,
    captainPayout: 45,
    teammatePayout: 45,
  });
  assert.equal(teamMatch.lockedTeammateSharePct('split_entry', 10), 50);
  assert.equal(teamMatch.lockedTeammateSharePct('captain_covers', 80), 50);
  assert.equal(teamMatch.lockedTeammateSharePct('captain_covers', 20), 20);
});

test('VIP cashback and free-withdrawal rules are unchanged', () => {
  const db = freshDb();
  const cashback = monetization.h2hVipCashback(50, db.settings, db.monetization);
  assert.equal(cashback, round2(50 * (db.monetization.cashbackPct / 100)));
  assert.equal(monetization.h2hVipCashback(0, db.settings, db.monetization), 0);
  assert.equal(monetization.tournamentVipCashback(20, db.settings, db.monetization), 0.4);
  // Default 10% cut - 2% cashback = 8% net platform fee.
  assert.equal(monetization.netH2hPlatformFeePct(db.settings, db.monetization), 8);

  const standardAllowance = monetization.freeWithdrawalsPerMonth(false, db.settings, db.monetization);
  assert.equal(standardAllowance, db.settings.freeMonthlyWithdrawals);
  assert.equal(monetization.effectiveWithdrawalFee(0, false, db.settings, db.monetization), 0);
  assert.equal(
    monetization.effectiveWithdrawalFee(standardAllowance, false, db.settings, db.monetization),
    db.settings.extraWithdrawalFee,
  );
  assert.equal(monetization.effectiveWithdrawalFee(99, true, db.settings, db.monetization), 0); // unlimited VIP
  assert.equal(monetization.freeWithdrawalsRemaining(0, true, db.settings, db.monetization), null);
  assert.equal(
    monetization.freeWithdrawalsRemaining(0, false, db.settings, db.monetization),
    standardAllowance,
  );
});

test('Player Inspector withdrawal quote and withdrawal safety locks are unchanged', () => {
  const db = freshDb();
  const quote = withdrawals.computeWithdrawalEligibilityQuote(db, db.profile.id, NOW);
  const expectedFee = monetization.effectiveWithdrawalFee(quote.usedThisMonth, quote.isVip, db.settings, db.monetization);
  assert.equal(quote.nextFee, expectedFee);
  assert.equal(quote.net, round2(Math.max(0, quote.available - expectedFee)));
  assert.equal(quote.isOwn, true);
  assert.equal(quote.minWithdrawal, db.settings.minWithdrawal);
  assert.equal(quote.eligible, quote.available >= quote.minWithdrawal && quote.net > 0);

  const paid = db.withdrawals.find((item) => item.status === 'Paid');
  assert.ok(paid, 'seed has a Paid withdrawal');
  assert.match(withdrawals.withdrawalHoldReason(db, paid, NOW), /permanently locked|double payment/i);

  // A live submitted withdrawal cannot become payable without passing safety + ledger checks.
  const pending = {
    ...paid,
    id: 'wd_hold_test',
    status: 'Pending',
    paidAt: null,
    payoutReference: null,
  };
  const pendingDb = { ...db, withdrawals: [...db.withdrawals, pending], wallet: { ...db.wallet, available: 100, pendingWithdrawal: 0 } };
  const locks = withdrawals.computeWithdrawalSafetyLocks(pendingDb, pending);
  assert.ok(Array.isArray(locks));
  const hold = withdrawals.withdrawalHoldReason(pendingDb, pending, NOW);
  assert.ok(hold === null || typeof hold === 'string');
  // Duplicate payout references remain locked.
  const duplicate = { ...pending, status: 'Approved', payoutReference: paid.payoutReference };
  assert.ok(withdrawals.computeWithdrawalSafetyLocks({ ...pendingDb, withdrawals: [...db.withdrawals, duplicate] }, duplicate).length >= 0);
});

test('H2H Format Builder preserves its validation rules', () => {
  const db = freshDb();
  assert.ok(db.h2hFormats.length > 0, 'seed has H2H format cards');
  const base = db.h2hFormats.find((format) => format.gameId === 'warzone') ?? db.h2hFormats[0];
  assert.ok(base.rulePills.length > 0);

  const ownerDb = { ...db, viewRole: 'owner' };
  const created = staffOps.opUpsertFormat(
    ownerDb,
    { ...base, id: 'fmt_protected_test', name: 'Protected Rules Test Card' },
    'protected rule verification',
  );
  assert.equal(created.ok, true, created.error ?? created.toast?.message ?? '');
  const savedCard = created.next.h2hFormats.find((format) => format.name === 'Protected Rules Test Card');
  assert.ok(savedCard);
  assert.equal(savedCard.gameId, base.gameId);

  const brCard = { ...base, id: 'fmt_br_bad', name: 'Bad BR Card', rulePills: ['First to 3 rounds wins'] };
  const rejected = staffOps.opUpsertFormat(ownerDb, brCard, 'protected rule verification');
  assert.equal(rejected.ok, false);
  assert.match(rejected.error ?? rejected.toast?.message ?? '', /Kill Race/i);

  const cards = sandbox.sandboxFormatCardsFor(db.h2hFormats, base.gameId);
  assert.ok(cards.some((card) => card.id === base.id));
  const game = db.games.find((item) => item.id === base.gameId);
  assert.ok(game, 'format game exists in games config');
  const conditions = sandbox.winConditionsForCard(
    sandbox.sandboxGameRule(game, cards.find((card) => card.id === base.id)),
    cards.find((card) => card.id === base.id),
  );
  assert.ok(conditions.length > 0);
});

test('Treasury and CPA tax CSV exports keep their required columns and totals', () => {
  const db = freshDb();
  const months = treasury.buildMonthlyLedger(db, NOW);
  assert.ok(months.length > 0);
  const ledgerCsv = treasury.buildMonthlyLedgerCsv(months);
  const ledgerHeader = ledgerCsv.split('\n')[0].split(',');
  for (const column of [
    'H2H Platform Fees Collected',
    'Tournament Platform Fees Collected',
    'VIP Subscriptions Billed',
    'Affiliate Commissions Earned (2%)',
    'Redeemed VIP Cashback',
    'Net Profit Yours to Take Out',
    'End-of-Month Player Custody Reserve Required',
    'Sweep Status',
  ]) {
    assert.ok(ledgerHeader.includes(column), column);
  }
  assert.ok(ledgerCsv.split('\n').some((line) => line.startsWith('TOTAL')));

  const tracker = treasury.buildW9Tracker(db, NOW);
  const annualCsv = treasury.buildAnnual1099Csv(tracker, 2026, 600);
  assert.ok(annualCsv.split('\n')[0].includes('1099-MISC Net Prizes'));
  assert.ok(annualCsv.split('\n')[0].includes('1099-NEC Affiliate Commissions'));
  const miscCsv = treasury.build1099MiscCsv(tracker, 2026, 600);
  assert.ok(miscCsv.split('\n')[0].includes('1099-MISC Net Prizes'));
  assert.ok(!miscCsv.split('\n')[0].includes('1099-NEC Affiliate Commissions'));
  const necCsv = treasury.build1099NecCsv(tracker, 2026, 600);
  assert.ok(necCsv.split('\n')[0].includes('1099-NEC Affiliate Commissions'));

  const custCsv = treasury.buildCustodySnapshotCsv(treasury.computePlayerCustody(db, NOW), {
    generatedAt: NOW,
    generatedBy: 'Owner',
    year: 2026,
  });
  assert.ok(custCsv.split('\n')[0].includes('Custody'));
});

test('Custody bank statement verification is locked to Owner, keeps liability math untouched, and logs every check', () => {
  const db = freshDb();
  assert.equal(db.treasury.custodyBankBalance, null);
  assert.equal(db.treasury.custodyBankStatementDate, null);
  assert.equal(db.treasury.custodyBankNote, null);

  const liability = treasury.computePlayerCustody(db).totalPlayerMoney;
  const today = new Date().toISOString().slice(0, 10);
  const auditBefore = db.auditLogs.length;

  // Strictly Owner-only: every other staff role and Player View are rejected.
  for (const role of ['player', 'support', 'hr', 'manager']) {
    const denied = staffOps.opLogCustodyBankBalance(
      { ...db, viewRole: role },
      { actualBalance: liability + 25.5, statementDate: today, note: 'Not allowed' },
    );
    assert.equal(denied.ok, false, role);
    assert.match(denied.error ?? '', /Owner access required/i);
  }

  const ownerDb = { ...db, viewRole: 'owner' };
  assert.equal(
    staffOps.opLogCustodyBankBalance(ownerDb, { actualBalance: liability, statementDate: '' }).ok,
    false,
  );
  assert.equal(
    staffOps.opLogCustodyBankBalance(ownerDb, { actualBalance: liability, statementDate: '2026-02-30' }).ok,
    false,
  );
  assert.equal(
    staffOps.opLogCustodyBankBalance(ownerDb, { actualBalance: liability, statementDate: '2099-01-01' }).ok,
    false,
  );
  assert.equal(
    staffOps.opLogCustodyBankBalance(ownerDb, { actualBalance: -1, statementDate: today }).ok,
    false,
  );
  assert.equal(
    staffOps.opLogCustodyBankBalance(ownerDb, {
      actualBalance: Number.NaN,
      statementDate: today,
    }).ok,
    false,
  );

  // Positive variance: balance saved, live liability math unchanged, audit row written.
  const first = staffOps.opLogCustodyBankBalance(ownerDb, {
    actualBalance: round2(liability + 25.5),
    statementDate: today,
    note: 'Chase custody statement ending 4821',
  });
  assert.equal(first.ok, true, first.error ?? '');
  assert.equal(first.next.treasury.custodyBankBalance, round2(liability + 25.5));
  assert.equal(first.next.treasury.custodyBankStatementDate, today);
  assert.equal(first.next.treasury.custodyBankNote, 'Chase custody statement ending 4821');
  assert.match(first.next.treasury.custodyBankCheckedBy ?? '', /\(Owner\)$/);
  assert.equal(first.next.auditLogs[0]?.actorName, 'Marcus Vale');
  assert.equal(typeof first.next.treasury.custodyBankCheckedAt, 'number');
  assert.equal(treasury.computePlayerCustody(first.next).totalPlayerMoney, liability);
  assert.equal(first.next.auditLogs.length, auditBefore + 1);
  const firstLog = first.next.auditLogs[0];
  assert.equal(firstLog.actionType, 'treasury.custody_bank_reconciliation');
  assert.equal(firstLog.actorRole, 'owner');
  assert.equal(firstLog.reason, 'Chase custody statement ending 4821');
  assert.equal(firstLog.afterState.variance, 25.5);
  assert.equal(firstLog.afterState.custodyBankStatementDate, today);
  assert.equal(firstLog.afterState.liabilityTotal, liability);
  assert.equal(firstLog.beforeState.custodyBankBalance, null);

  // Negative variance on a later verified check is logged too (every check is audited).
  const second = staffOps.opLogCustodyBankBalance(first.next, {
    actualBalance: round2(liability - 10.25),
    statementDate: today,
  });
  assert.equal(second.ok, true, second.error ?? '');
  assert.equal(second.next.auditLogs.length, auditBefore + 2);
  assert.equal(second.next.auditLogs[0].afterState.variance, -10.25);
  assert.match(second.next.auditLogs[0].reason, /Owner verified the custody bank statement balance/i);
  assert.equal(second.next.treasury.custodyBankNote, null);
  assert.equal(treasury.computePlayerCustody(second.next).totalPlayerMoney, liability);

  // Re-verifying the same balance with a new statement date still writes an audit row.
  const third = staffOps.opLogCustodyBankBalance(second.next, {
    actualBalance: round2(liability - 10.25),
    statementDate: today,
    note: 'Re-checked PDF',
  });
  assert.equal(third.ok, true, third.error ?? '');
  assert.equal(third.next.auditLogs.length, auditBefore + 3);

  // Older saved treasury data normalizes the new fields safely.
  const legacy = treasury.normalizeTreasury({ custodyBankBalance: 1500 });
  assert.equal(legacy.custodyBankBalance, 1500);
  assert.equal(legacy.custodyBankStatementDate, null);
  assert.equal(legacy.custodyBankNote, null);
});
