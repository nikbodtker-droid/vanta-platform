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

const seed = await import(pathToFileURL(path.join(ROOT, 'src/data/seed.ts')).href);
const creator = await import(pathToFileURL(path.join(ROOT, 'src/lib/creatorProgram.ts')).href);
const treasury = await import(pathToFileURL(path.join(ROOT, 'src/lib/treasury.ts')).href);
const withdrawals = await import(pathToFileURL(path.join(ROOT, 'src/lib/withdrawals.ts')).href);
const settlement = await import(pathToFileURL(path.join(ROOT, 'src/lib/settlement.ts')).href);
const rbac = await import(pathToFileURL(path.join(ROOT, 'src/lib/rbac.ts')).href);

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const freshDb = () => seed.createSeedDatabase(NOW);
const ROOM = { id: 'm_test_creator_a', roomCode: 'VNT-TEST-A', game: 'g_warzone', entryFee: 100, opponentId: 'p_shadow' };
const TOURNAMENT = {
  id: 't_test_creator_a',
  title: 'Creator Test Cup',
  game: 'g_warzone',
  entryFee: 50,
  registeredPlayers: [
    { username: 'LunaFrag', userId: 'p_luna' },
    { username: 'RivalOne', userId: 'p_rival' },
  ],
};
const asRole = (db, role) => ({ ...db, viewRole: role });

test('1. Creator code validation enforces format, reserved names, profanity and cross-system uniqueness', () => {
  const db = freshDb();
  assert.equal(creator.validateCreatorCode(db, 'ab').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'this-code-is-way-too-long').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'BAD CODE!').ok, false);
  const lower = creator.validateCreatorCode(db, 'newstar');
  assert.equal(lower.ok, true);
  assert.equal(lower.normalized, 'NEWSTAR');
  assert.equal(creator.validateCreatorCode(db, 'VANTA').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'ADMIN').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'FUCK').ok, false);
  // Active creator code, pending application code, redirect code and standard referral code are all blocked.
  assert.equal(creator.validateCreatorCode(db, 'NOVACLUTCH').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'EMBERLIVE').ok, false);
  assert.equal(creator.validateCreatorCode(db, 'NEONPLAYS').ok, false);
  if (db.affiliate.referralCode) {
    assert.equal(creator.validateCreatorCode(db, db.affiliate.referralCode).ok, false);
  }
  // Released old code is free for reuse.
  assert.equal(creator.validateCreatorCode(db, 'NEONLIVE').ok, true);
  // The creator's own active code is only allowed when explicitly unchanged (staff edit flow).
  assert.equal(creator.validateCreatorCode(db, 'NEONPHANTOM', { forCreatorUserId: 'u_you' }).ok, false);
  assert.equal(
    creator.validateCreatorCode(db, 'NEONPHANTOM', { forCreatorUserId: 'u_you', allowUnchanged: true }).ok,
    true,
  );
});

test('2. Self-service code update updates link, history, audit, keeps referrals bound to creator_user_id and redirects old code', () => {
  let db = freshDb();
  const before = creator.creatorReferredPlayers(db, 'u_you').map((item) => item.referredUserId);
  const referredBefore = before.length;
  assert.ok(referredBefore >= 4);

  const res = creator.opUpdateMyCreatorCode(db, 'neon_nova', { redirectOldCode: true, now: NOW + 1000 });
  assert.equal(res.ok, true, res.error);
  db = res.next;

  const partner = creator.creatorPartnerForUser(db, 'u_you');
  assert.equal(partner.code, 'NEON_NOVA');
  assert.equal(creator.creatorLink(partner.code), 'vanta.gg/c/NEON_NOVA');
  assert.equal(partner.codeHistory[0].code, 'NEONPHANTOM');
  assert.equal(partner.codeHistory[0].redirectedTo, 'NEON_NOVA');
  assert.equal(partner.codeHistory[0].retiredAt, NOW + 1000);
  // Old code redirects to the same partner; referrals remain permanently bound by creator_user_id.
  const resolvedOld = creator.resolveCreatorCode(db, 'NEONPHANTOM');
  assert.equal(resolvedOld.partner.userId, 'u_you');
  assert.equal(resolvedOld.partner.code, 'NEON_NOVA');
  assert.equal(resolvedOld.redirected, true);
  assert.equal(creator.resolveCreatorCode(db, 'NEON_NOVA').partner.userId, 'u_you');
  assert.deepEqual(
    creator.creatorReferredPlayers(db, 'u_you').map((item) => item.referredUserId),
    before,
  );
  const audit = db.auditLogs.find((entry) => entry.actionType === 'creator.code.update');
  assert.ok(audit);
  assert.equal(audit.beforeState.code, 'NEONPHANTOM');
  assert.equal(audit.afterState.old_code, 'NEONPHANTOM');
  assert.equal(audit.afterState.new_code, 'NEON_NOVA');
  assert.equal(audit.createdAt, NOW + 1000);

  // A match settled after the code change still credits the same creator and records the new code.
  const walletBefore = db.wallet.available;
  const credited = creator.settleCreatorH2hCommission(db, ROOM, { id: 'p_shadow', username: 'ShadowStriker' }, NOW + 2000);
  assert.equal(credited.credits.length, 1);
  db = credited.db;
  const commission = db.creatorProgram.commissions.find((item) => item.eventKey === `h2h:${ROOM.id}:p_shadow`);
  assert.equal(commission.creatorUserId, 'u_you');
  assert.equal(commission.creatorCodeAtSettlement, 'NEON_NOVA');
  assert.equal(commission.amount, 2);
  assert.equal(db.wallet.available, walletBefore + 2);
});

test('3. Releasing an old code frees it for reuse and records history', () => {
  let db = freshDb();
  const res = creator.opUpdateMyCreatorCode(db, 'NEONFREE', { redirectOldCode: false, now: NOW + 3000 });
  assert.equal(res.ok, true, res.error);
  db = res.next;
  assert.equal(creator.resolveCreatorCode(db, 'NEONPHANTOM'), null);
  assert.equal(creator.validateCreatorCode(db, 'NEONPHANTOM').ok, true);
  assert.equal(creator.creatorPartnerForUser(db, 'u_you').codeHistory[0].redirectedTo ?? null, null);
});

test('4. Application flow, RBAC and Owner/Manager approval with editable initial code', () => {
  const db = freshDb();
  // Remove the demo creator so u_you is a regular player who can apply.
  db.creatorProgram.partners = db.creatorProgram.partners.filter((item) => item.userId !== 'u_you');
  db.creatorProgram.applications = db.creatorProgram.applications.filter((item) => item.applicantUserId !== 'u_you');
  const handles = { twitch: 'NeonPhantom', youtube: '', tiktok: '', kick: '' };
  assert.equal(
    creator.opApplyCreatorPartner(db, { handles: { twitch: '', youtube: '', tiktok: '', kick: '' }, primaryLink: 'twitch.tv/x', followerCount: 10, requestedCode: 'NEONAPPLY' }).ok,
    false,
  );
  const applied = creator.opApplyCreatorPartner(
    db,
    { handles, primaryLink: 'https://twitch.tv/NeonPhantom', followerCount: 48200, requestedCode: 'neonapply' },
    NOW + 10,
  );
  assert.equal(applied.ok, true, applied.error);
  const appliedDb = applied.next;
  assert.equal(creator.creatorApplicationForUser(appliedDb, 'u_you').status, 'Pending');
  assert.equal(creator.creatorApplicationForUser(appliedDb, 'u_you').requestedCode, 'NEONAPPLY');
  assert.equal(creator.opApplyCreatorPartner(appliedDb, { handles, primaryLink: 'twitch.tv/NeonPhantom', followerCount: 1, requestedCode: 'SECONDTRY' }).ok, false);

  // Support and player roles cannot review; Manager and Owner can via payouts.review.
  assert.equal(creator.opReviewCreatorApplication(asRole(appliedDb, 'support'), applied.id, 'Approved', { reason: 'looks good', code: 'NEONOK' }).ok, false);
  assert.equal(creator.opReviewCreatorApplication(asRole(appliedDb, 'player'), applied.id, 'Approved', { reason: 'looks good', code: 'NEONOK' }).ok, false);
  assert.equal(rbac.can('manager', 'payouts.review'), true);
  assert.equal(rbac.can('owner', 'payouts.review'), true);
  const approved = creator.opReviewCreatorApplication(asRole(appliedDb, 'manager'), applied.id, 'Approved', {
    reason: 'Verified channel metrics',
    code: 'neonapproved',
  }, NOW + 20);
  assert.equal(approved.ok, true, approved.error);
  const partner = creator.creatorPartnerForUser(approved.next, 'u_you');
  assert.equal(partner.code, 'NEONAPPROVED');
  assert.equal(partner.status, 'active');
  assert.equal(partner.approvedBy.startsWith('Dana') || partner.approvedBy.length > 0, true);
  assert.equal(creator.creatorApplicationForUser(approved.next, 'u_you').assignedCode, 'NEONAPPROVED');
  assert.ok(approved.next.auditLogs.some((entry) => entry.actionType === 'creator.application.approve'));

  // Reject flow: seeded pending app rejected by Owner with audit entry.
  const ownerDb = asRole(appliedDb, 'owner');
  const pendingApp = ownerDb.creatorProgram.applications.find((item) => item.status === 'Pending');
  const rejected = creator.opReviewCreatorApplication(ownerDb, pendingApp.id, 'Rejected', { reason: 'Channel metrics could not be verified' }, NOW + 30);
  assert.equal(rejected.ok, true, rejected.error);
  assert.equal(creator.creatorApplicationForUser(rejected.next, pendingApp.applicantUserId).status, 'Rejected');
  assert.ok(rejected.next.auditLogs.some((entry) => entry.actionType === 'creator.application.reject'));
});

test('5. Staff promote, edit code with redirect, code history and pause/activate', () => {
  const db = freshDb();
  const managerDb = asRole(db, 'manager');
  const supportDb = asRole(db, 'support');
  assert.equal(
    creator.opUpsertCreatorPartner(managerDb, { userId: 'p_ember', username: 'EmberQuinn', code: 'EMBERTEST' }, 'Promote creator').ok,
    true,
  );
  // Re-promoting an existing partner changes the code and keeps the old one as history.
  const edit = creator.opUpsertCreatorPartner(
    managerDb,
    { userId: 'p_nova', username: 'NovaClutch', code: 'NOVANEW', redirectOldCode: true },
    'Creator requested code refresh',
    NOW + 50,
  );
  assert.equal(edit.ok, true, edit.error);
  const nova = creator.creatorPartnerForUser(edit.next, 'p_nova');
  assert.equal(nova.code, 'NOVANEW');
  assert.equal(nova.codeHistory[0].code, 'NOVACLUTCH');
  assert.equal(nova.codeHistory[0].redirectedTo, 'NOVANEW');
  assert.equal(creator.resolveCreatorCode(edit.next, 'NOVACLUTCH').partner.userId, 'p_nova');
  const audit = edit.next.auditLogs.find((entry) => entry.actionType === 'creator.code.update');
  assert.equal(audit.beforeState.code, 'NOVACLUTCH');
  assert.equal(audit.afterState.old_code, 'NOVACLUTCH');
  assert.equal(audit.afterState.new_code, 'NOVANEW');
  assert.equal(edit.next.auditLogs.some((entry) => entry.actionType === 'creator.partner.update' && entry.targetId === 'p_ember'), false);

  assert.equal(creator.opSetCreatorPartnerStatus(supportDb, 'p_nova', 'paused', 'Abuse review').ok, false);
  const paused = creator.opSetCreatorPartnerStatus(managerDb, 'p_nova', 'paused', 'Abuse review', NOW + 60);
  assert.equal(paused.ok, true, paused.error);
  assert.equal(creator.creatorPartnerForUser(paused.next, 'p_nova').status, 'paused');
  assert.ok(paused.next.auditLogs.some((entry) => entry.actionType === 'creator.partner.status'));
  const active = creator.opSetCreatorPartnerStatus(
    { ...paused.next, viewRole: 'manager' },
    'p_nova',
    'active',
    'Review cleared',
    NOW + 70,
  );
  assert.equal(active.ok, true, active.error);
  assert.equal(creator.creatorPartnerForUser(active.next, 'p_nova').status, 'active');

  // Staff rows report volume, commission, referred players and blocked counts.
  const rows = creator.creatorAffiliateStaffRows(db);
  const neon = rows.find((row) => row.partner.userId === 'u_you');
  assert.equal(neon.totalVolume, 350);
  assert.equal(neon.commissionEarned, 7);
  assert.equal(neon.referredPlayers, 4);
  assert.ok(neon.blockedCount >= 1);
});

test('6. H2H and tournament settlements credit flat 2% to Available Cash with 0x play-through and are idempotent', () => {
  let db = freshDb();
  const beforeWallet = db.wallet.available;
  const beforeTx = db.transactions.length;

  const h2h = creator.settleCreatorH2hCommission(db, ROOM, { id: 'p_shadow', username: 'ShadowStriker' }, NOW + 100);
  assert.equal(h2h.credits.length, 1);
  db = h2h.db;
  assert.equal(h2h.credits[0].amount, 2);
  const h2hCommission = db.creatorProgram.commissions.find((item) => item.eventKey === `h2h:${ROOM.id}:p_shadow`);
  assert.equal(h2hCommission.status, 'Credited');
  assert.equal(h2hCommission.base, 100);
  assert.equal(h2hCommission.amount, 2);
  assert.equal(h2hCommission.bucket, 'available_cash');
  assert.equal(h2hCommission.playThrough, 0);
  assert.equal(h2hCommission.label, 'Creator 2% Match Commission • 0x Play-Through');
  const ledger = db.transactions[0];
  assert.equal(ledger.title, 'Creator 2% Match Commission • 0x Play-Through');
  assert.equal(ledger.amount, 2);
  assert.equal(ledger.type, 'commission');
  assert.equal(ledger.status, 'Completed');
  assert.equal(ledger.bucket, 'available_cash');
  assert.ok(ledger.detail.includes('VNT-TEST-A'));
  assert.ok(ledger.detail.includes('0x play-through'));
  assert.equal(db.wallet.available, beforeWallet + 2);
  assert.equal(db.transactions.length, beforeTx + 1);

  // Idempotence: replaying the same match never pays twice.
  const replay = creator.settleCreatorH2hCommission(db, ROOM, { id: 'p_shadow', username: 'ShadowStriker' }, NOW + 200);
  assert.equal(replay.credits.length, 0);
  db = replay.db;
  assert.equal(db.wallet.available, beforeWallet + 2);
  assert.equal(db.transactions.length, beforeTx + 1);

  // Tournament: 2% of each referred entrant's own entry fee (LunaFrag paid $50 -> $1.00).
  const tour = creator.settleCreatorTournamentCommission(db, TOURNAMENT, NOW + 300);
  assert.equal(tour.credits.length, 1);
  db = tour.db;
  assert.equal(tour.credits[0].amount, 1);
  const tourCommission = db.creatorProgram.commissions.find((item) => item.eventKey === `tournament:${TOURNAMENT.id}:p_luna`);
  assert.equal(tourCommission.source, 'tournament');
  assert.equal(tourCommission.base, 50);
  assert.equal(tourCommission.amount, 1);
  assert.equal(tourCommission.bucket, 'available_cash');
  assert.equal(db.wallet.available, beforeWallet + 3);
  const tourReplay = creator.settleCreatorTournamentCommission(db, TOURNAMENT, NOW + 400);
  assert.equal(tourReplay.credits.length, 0);

  // Zero entry fee never produces a commission.
  const free = creator.settleCreatorH2hCommission(db, { ...ROOM, id: 'm_free_creator', entryFee: 0 }, null, NOW + 500);
  assert.equal(free.credits.length, 0);
});

test('7. Anti-fraud guardrails block self-referrals, matching IP/device, overturned/cheater forfeits and paused codes', () => {
  let db = freshDb();
  const blockedStatus = (settlementResult, dbAfter, eventKey) =>
    dbAfter.creatorProgram.commissions.find((item) => item.eventKey === eventKey && item.status === 'Blocked');

  // Matching IP / device (p_vortex is flagged).
  const vortex = creator.settleCreatorH2hCommission(db, { ...ROOM, id: 'm_test_vortex', roomCode: 'VNT-TEST-V', opponentId: 'p_vortex' }, { id: 'p_vortex', username: 'VortexKing' }, NOW + 10);
  assert.equal(vortex.credits.length, 0);
  db = vortex.db;
  const vortexBlocked = blockedStatus(vortex, db, 'h2h:m_test_vortex:p_vortex');
  assert.ok(vortexBlocked);
  assert.ok(vortexBlocked.reason.startsWith('SAME_IP_OR_DEVICE_BLOCKED'));

  // Overturned / cheater forfeit.
  const walletBeforeOverturn = db.wallet.available;
  const overturn = creator.settleCreatorH2hCommission(db, { ...ROOM, id: 'm_test_cheat' }, { id: 'p_shadow', username: 'ShadowStriker' }, NOW + 20, { overturned: true });
  assert.equal(overturn.credits.length, 0);
  assert.equal(overturn.db.wallet.available, walletBeforeOverturn);
  const cheatBlocked = blockedStatus(overturn, overturn.db, 'h2h:m_test_cheat:p_shadow');
  assert.ok(cheatBlocked);
  assert.ok(cheatBlocked.reason.startsWith('OVERTURNED_OR_CHEATER_FORFEIT'));

  const tourOverturn = creator.settleCreatorTournamentCommission(overturn.db, TOURNAMENT, NOW + 30, { cheaterForfeit: true });
  assert.equal(tourOverturn.credits.length, 0);
  assert.ok(blockedStatus(tourOverturn, tourOverturn.db, `tournament:${TOURNAMENT.id}:p_luna`));

  // Paused creator code: new credits blocked, existing cash and referrals stay intact.
  const pausedDb = creator.opSetCreatorPartnerStatus(asRole(db, 'owner'), 'u_you', 'paused', 'Temporary pause', NOW + 40).next;
  const walletBeforePaused = pausedDb.wallet.available;
  const pausedSettle = creator.settleCreatorH2hCommission(pausedDb, { ...ROOM, id: 'm_test_paused' }, { id: 'p_shadow', username: 'ShadowStriker' }, NOW + 50);
  assert.equal(pausedSettle.credits.length, 0);
  assert.equal(pausedSettle.db.wallet.available, walletBeforePaused);
  const pausedBlock = blockedStatus(pausedSettle, pausedSettle.db, 'h2h:m_test_paused:p_shadow');
  assert.ok(pausedBlock);
  assert.ok(pausedBlock.reason.startsWith('CREATOR_PAUSED'));
  assert.equal(pausedSettle.db.creatorProgram.referrals.length, db.creatorProgram.referrals.length);

  // Self-referral flag on the referral record is blocked.
  const selfDb = freshDb();
  selfDb.creatorProgram.referrals.push({
    id: 'cref_self_test',
    creatorUserId: 'u_you',
    referredUserId: 'p_self_test',
    username: 'SelfTester',
    joinedAt: NOW,
    codeAtSignup: 'NEONPHANTOM',
    signupIp: '1.1.1.1',
    deviceFingerprint: 'dev-self',
    ipFlagged: false,
    deviceFlagged: false,
    selfReferralFlagged: true,
    paidH2h: 0,
    paidTournaments: 0,
    commissionEarned: 0,
    lastSettledAt: null,
  });
  const selfResult = creator.settleCreatorH2hCommission(selfDb, { ...ROOM, id: 'm_test_self', opponentId: 'p_self_test' }, { id: 'p_self_test', username: 'SelfTester' }, NOW + 60);
  assert.equal(selfResult.credits.length, 0);
  assert.ok(blockedStatus(selfResult, selfResult.db, 'h2h:m_test_self:p_self_test').reason.startsWith('SELF_REFERRAL_BLOCKED'));
});

test('8. Treasury Card 1/Card 2, W-9/1099-NEC and Withdrawal quote stay synced with creator cash', () => {
  let db = freshDb();
  const custody = treasury.computePlayerCustody(db, NOW);
  assert.equal(custody.creatorUnclaimedAffiliateCash, 8.2);
  assert.equal(custody.standardUnclaimedAffiliateCash, 2);
  assert.equal(custody.unclaimedAffiliateCash, 10.2);
  const liveMonth = treasury.buildMonthlyLedger(db, NOW).find((row) => row.source === 'live');
  assert.ok(liveMonth);
  const sameMonth = (stamp) => {
    const date = new Date(stamp);
    return date.getFullYear() === new Date(NOW).getFullYear() && date.getMonth() === new Date(NOW).getMonth();
  };
  const creatorMonth = db.creatorProgram.commissions
    .filter((item) => item.status === 'Credited' && sameMonth(item.createdAt))
    .reduce((sum, item) => sum + item.amount, 0);
  const standardMonth = db.affiliate.commissions
    .filter((item) => item.status === 'Credited' && sameMonth(item.createdAt))
    .reduce((sum, item) => sum + item.amount, 0);
  assert.ok(creatorMonth > 0);
  assert.equal(liveMonth.affiliateCommissions, Math.round((standardMonth + creatorMonth) * 100) / 100);

  const tracker = treasury.buildW9Tracker(db, NOW);
  const neon = tracker.find((row) => row.userId === 'u_you');
  assert.ok(neon);
  const standardYear = db.affiliate.commissions
    .filter((item) => item.status === 'Credited' && new Date(item.createdAt).getFullYear() === 2026)
    .reduce((sum, item) => sum + item.amount, 0);
  assert.equal(neon.affiliateCommissions, Math.round((standardYear + 7) * 100) / 100);
  // The seed demo player already crossed $600 net winnings without a W-9, so the existing hard block stays active.
  assert.equal(neon.w9Required, true);
  assert.equal(neon.payoutBlocked, true);
  assert.ok(treasury.w9PayoutBlockReason(db, 'u_you', NOW).includes('W-9 Required'));
  const nova = tracker.find((row) => row.userId === 'p_nova');
  assert.ok(nova);
  // Demo tax profile baseline ($148.25) + Creator Partner 2% commissions ($1.20) = $149.45.
  assert.equal(nova.affiliateCommissions, 149.45);

  // $600 hard block: creator commissions alone crossing the threshold require W-9 and block payout.
  const heavy = freshDb();
  heavy.creatorProgram.commissions.push({
    id: 'ccom_heavy',
    creatorUserId: 'u_you',
    creatorCodeAtSettlement: 'NEONPHANTOM',
    referredUserId: 'p_shadow',
    referredUsername: 'ShadowStriker',
    source: 'h2h',
    game: 'Call of Duty: Warzone',
    matchId: 'VNT-HEAVY',
    reference: 'VNT-HEAVY',
    base: 30000,
    amount: 600,
    bucket: 'available_cash',
    playThrough: 0,
    status: 'Credited',
    label: 'Creator 2% Match Commission • 0x Play-Through',
    createdAt: NOW - 1000,
    eventKey: 'h2h:m_heavy:p_shadow',
  });
  const heavyRow = treasury.w9RowFor(heavy, 'u_you', NOW);
  assert.equal(heavyRow.w9Required, true);
  assert.equal(heavyRow.payoutBlocked, true);
  // 1099-NEC export picks up the creator's creator + standard commissions once at/above threshold.
  const csv = treasury.build1099NecCsv(treasury.buildW9Tracker(heavy, NOW), 2026, 600);
  assert.ok(csv.includes('u_you'));
  assert.ok(csv.includes('NeonPhantom'));
  assert.ok(treasury.w9PayoutBlockReason(heavy, 'u_you', NOW).includes('W-9 Required'));

  // Withdrawal eligibility quote: creator commission cash is 1:1 eligible with 0x play-through.
  const quote = withdrawals.computeWithdrawalEligibilityQuote(db, 'u_you', NOW);
  assert.equal(quote.creatorCommissionsYtd, 7);
  assert.equal(quote.creatorCommissionCash, 7);
  assert.ok(db.wallet.available >= 7);
  assert.equal(quote.eligible, db.wallet.available >= db.settings.minWithdrawal);
});

test('9. H2H settlement pipeline triggers creator commission only on valid settled completion', () => {
  const db = freshDb();
  const baseMatch = db.matches.find((match) => match.mode === 'h2h' && match.status !== 'completed') ?? db.matches[0];
  assert.ok(baseMatch);
  const match = {
    ...baseMatch,
    id: 'm_pipeline_creator',
    mode: 'h2h',
    status: 'awaiting_confirmation',
    entryFee: 100,
    opponentId: 'p_shadow',
    roomCode: 'VNT-PIPE-C',
    confirmationDeadline: null,
    result: null,
  };
  const dbWithMatch = {
    ...db,
    matches: [match, ...db.matches.filter((item) => item.id !== baseMatch.id)],
  };
  const outcome = settlement.settleH2hMatch(dbWithMatch, 'm_pipeline_creator', 'win', 'confirm');
  const creatorCommission = outcome.db.creatorProgram.commissions.find(
    (item) => item.eventKey === 'h2h:m_pipeline_creator:p_shadow',
  );
  assert.ok(creatorCommission, 'expected creator commission from settleH2hMatch');
  assert.equal(creatorCommission.amount, 2);
  assert.equal(creatorCommission.bucket, 'available_cash');
  assert.equal(outcome.creatorCredits.length, 1);
  assert.equal(outcome.creatorCredits[0].amount, 2);

  // A cheater forfeit settled through the same pipeline records a blocked $0 commission.
  const forfeitMatch = { ...match, id: 'm_pipeline_forfeit' };
  const forfeit = settlement.settleH2hMatch(
    { ...dbWithMatch, matches: [forfeitMatch, ...dbWithMatch.matches.filter((item) => item.id !== 'm_pipeline_creator')] },
    'm_pipeline_forfeit',
    'win',
    'confirm',
    { cheaterForfeit: true },
  );
  assert.equal(forfeit.creatorCredits.length, 0);
  const blocked = forfeit.db.creatorProgram.commissions.find((item) => item.eventKey === 'h2h:m_pipeline_forfeit:p_shadow');
  assert.ok(blocked);
  assert.equal(blocked.status, 'Blocked');
  assert.equal(blocked.amount, 0);
});
