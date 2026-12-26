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
const monetization = await import(pathToFileURL(path.join(ROOT, 'src/lib/monetization.ts')).href);
const treasury = await import(pathToFileURL(path.join(ROOT, 'src/lib/treasury.ts')).href);
const rbac = await import(pathToFileURL(path.join(ROOT, 'src/lib/rbac.ts')).href);

const NOW = Date.parse('2026-12-26T12:00:00.000Z');
const freshDb = () => seed.createSeedDatabase(NOW);
const asRole = (db, role) => ({ ...db, viewRole: role });
const ROOM = { id: 'm_tier_creator', roomCode: 'VNT-TIER-C', game: 'g_warzone', entryFee: 100, opponentId: 'p_rogue' };

test('unified referral tiers enforce exact Creator, VIP and Free rules', () => {
  const db = freshDb();
  // Seed demo account is an active Creator Partner with Complimentary Creator VIP and 0x Available Cash.
  const creatorState = creator.referralTierForUser(db, db.profile.id);
  assert.equal(creatorState.tier, 'creator_partner');
  assert.equal(creatorState.isCreatorPartner, true);
  assert.equal(creatorState.isVip, true);
  assert.equal(creatorState.isComplimentaryVip, true);
  assert.equal(creatorState.unlocked, true);
  assert.equal(creatorState.bucket, 'available_cash');
  assert.equal(creatorState.playThrough, 0);
  assert.equal(creatorState.payoutPct, 2);
  assert.equal(db.membership.active, true);
  assert.equal(db.membership.plan, 'Complimentary Creator VIP');
  assert.equal(db.membership.priceMonthly, 0);
  assert.equal(creatorState.badge, 'CREATOR PARTNER · 2.0% PER SETTLED MATCH · 0X PLAY-THROUGH · CREDITED TO AVAILABLE CASH');

  // Standard VIP tier: instant unlock, Play Credits (play-through required), never Available Cash.
  const vipDb = creator.applyTestLoginPersona(db, 'vip', NOW);
  const vipState = creator.referralTierForUser(vipDb, vipDb.profile.id);
  assert.equal(vipState.tier, 'vip');
  assert.equal(vipState.isCreatorPartner, false);
  assert.equal(vipState.unlocked, true);
  assert.equal(vipState.bucket, 'play_credits');
  assert.equal(vipState.badge, 'VIP INSTANT UNLOCK · CREDITED TO PLAY CREDITS (PLAY-THROUGH REQUIRED TO WITHDRAW)');
  assert.equal(vipDb.membership.active, true);
  assert.equal(vipDb.membership.priceMonthly, 19.99);
  assert.equal(monetization.affiliatePayoutBucket(true, vipDb.monetization), 'play_credits');
  assert.equal(monetization.affiliatePayoutBucket(false, vipDb.monetization), 'play_credits');
  // Pausing the creator preserves the creator record, code and history.
  assert.equal(creator.creatorPartnerForUser(vipDb, vipDb.profile.id).status, 'paused');
  assert.equal(creator.creatorPartnerForUser(vipDb, vipDb.profile.id).code, 'NEONPHANTOM');

  // Regular Free Player: 10/10 gate on H2H OR tournament entries, then Play Credits.
  const freeDb = creator.applyTestLoginPersona(db, 'free', NOW);
  const freeState = creator.referralTierForUser(freeDb, freeDb.profile.id);
  assert.equal(freeState.tier, 'free_locked');
  assert.equal(freeState.unlocked, false);
  assert.equal(freeState.bucket, 'play_credits');
  assert.equal(freeState.h2hTarget, 10);
  assert.equal(freeState.tournamentTarget, 10);
  assert.equal(freeState.badge, '');
  const progress = monetization.affiliateProgress(freeDb);
  assert.equal(progress.h2hTarget, 10);
  assert.equal(progress.tournamentTarget, 10);
  assert.equal(progress.paidH2h, 2);
  assert.equal(progress.paidTournaments, 0);
  assert.equal(progress.unlocked, false);

  // 9 settled H2H matches is still locked; the 10th unlocks the link.
  const baseMatch = freeDb.matches[0];
  const nine = {
    ...freeDb,
    matches: [
      ...freeDb.matches,
      ...Array.from({ length: 7 }, (_, i) => ({
        ...baseMatch,
        id: `m_tier_free_${i}`,
        status: 'completed',
        entryFee: 10,
        result: 'win',
      })),
    ],
  };
  assert.equal(creator.referralTierForUser(nine, nine.profile.id).tier, 'free_locked');
  const ten = {
    ...nine,
    matches: [
      ...nine.matches,
      { ...baseMatch, id: 'm_tier_free_10', status: 'completed', entryFee: 10, result: 'win' },
    ],
  };
  const unlockedFree = creator.referralTierForUser(ten, ten.profile.id);
  assert.equal(unlockedFree.tier, 'free_unlocked');
  assert.equal(unlockedFree.unlocked, true);
  assert.equal(unlockedFree.bucket, 'play_credits');
  assert.equal(unlockedFree.badge, 'UNLOCKED · CREDITED TO PLAY CREDITS (PLAY-THROUGH REQUIRED TO WITHDRAW)');

  // Tournament path: 10 settled paid tournament entries unlock without 10 H2H matches.
  const tournamentDb = {
    ...freeDb,
    matches: [],
    tournaments: Array.from({ length: 10 }, (_, i) => ({
      ...freeDb.tournaments[0],
      id: `t_tier_free_${i}`,
      entryFee: 10,
      status: 'completed',
      registeredPlayers: [{ username: freeDb.profile.username, playerId: freeDb.profile.id, isUser: true }],
    })),
  };
  assert.equal(creator.referralTierForUser(tournamentDb, tournamentDb.profile.id).tier, 'free_unlocked');
  const nineTournaments = {
    ...tournamentDb,
    tournaments: tournamentDb.tournaments.slice(0, 9),
  };
  assert.equal(creator.referralTierForUser(nineTournaments, nineTournaments.profile.id).tier, 'free_locked');
});

test('Player Inspector Save Partner Terms: Owner/Manager only, custom rate, comp VIP, attribution lock and audit', () => {
  // Support, HR and Player roles cannot save.
  const db = freshDb();
  for (const role of ['player', 'support', 'hr']) {
    const denied = creator.opSaveCreatorPartnerTerms(asRole(db, role), {
      userId: 'p_nova',
      isCreatorPartner: true,
      payoutPct: 4,
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error ?? '', /Owner or Manager/i);
  }
  assert.equal(rbac.can('owner', 'payouts.review'), true);
  assert.equal(rbac.can('manager', 'payouts.review'), true);
  assert.equal(rbac.can('support', 'payouts.review'), false);
  assert.equal(rbac.can('hr', 'payouts.review'), false);

  // Invalid rates are rejected (outside 0.5–10.0 or not on the 0.5 step grid).
  for (const bad of [0.4, 10.5, 2.25, Number.NaN]) {
    assert.equal(
      creator.opSaveCreatorPartnerTerms(asRole(db, 'owner'), {
        userId: 'p_nova',
        isCreatorPartner: true,
        payoutPct: bad,
      }).ok,
      false,
    );
  }

  // Manager sets NovaClutch to 5.5%. Attribution stays on creator_user_id and history is preserved.
  const beforeRefs = creator.creatorReferredPlayers(db, 'p_nova').map((r) => `${r.referredUserId}:${r.id}`).sort();
  const saved = creator.opSaveCreatorPartnerTerms(
    asRole(db, 'manager'),
    { userId: 'p_nova', username: 'NovaClutch', isCreatorPartner: true, payoutPct: 5.5 },
    'Agreed 5.5% creator rate',
    NOW + 10,
  );
  assert.equal(saved.ok, true, saved.error);
  const partner = creator.creatorPartnerForUser(saved.next, 'p_nova');
  assert.equal(partner.payoutPct, 5.5);
  assert.equal(partner.status, 'active');
  assert.equal(partner.complimentaryVip, true);
  assert.equal(partner.code, 'NOVACLUTCH');
  assert.deepEqual(
    creator.creatorReferredPlayers(saved.next, 'p_nova').map((r) => `${r.referredUserId}:${r.id}`).sort(),
    beforeRefs,
  );
  const audit = saved.next.auditLogs[0];
  assert.equal(audit.actionType, 'CREATOR_PARTNER_UPDATED');
  assert.equal(audit.targetTable, 'creator_partners');
  assert.equal(audit.targetId, 'p_nova');
  assert.equal(audit.actorRole, 'manager');
  assert.equal(audit.beforeState.payout_pct, 2);
  assert.equal(audit.afterState.old_payout_pct, 2);
  assert.equal(audit.afterState.new_payout_pct, 5.5);
  assert.equal(audit.afterState.old_is_creator_partner, true);
  assert.equal(audit.afterState.new_is_creator_partner, true);
  assert.ok(audit.afterState.timestamp);
  assert.equal(audit.reason, 'Agreed 5.5% creator rate');

  // Creator settlement uses the exact custom rate: 5.5% of a $100 paid entry = $5.50 in Available Cash (0x).
  // p_rogue is permanently attributed to p_nova (creator_user_id), so the custom rate applies.
  let dbAfter = saved.next;
  const h2h = creator.settleCreatorH2hCommission(dbAfter, ROOM, { id: 'p_rogue', username: 'RogueTide' }, NOW + 20);
  assert.equal(h2h.credits.length, 1);
  dbAfter = h2h.db;
  assert.equal(h2h.credits[0].amount, 5.5);
  const commission = dbAfter.creatorProgram.commissions.find((c) => c.eventKey === `h2h:${ROOM.id}:p_rogue`);
  assert.equal(commission.amount, 5.5);
  assert.equal(commission.commissionPct, 5.5);
  assert.equal(commission.creatorUserId, 'p_nova');
  assert.equal(commission.bucket, 'available_cash');
  assert.equal(commission.playThrough, 0);
  assert.equal(commission.label, 'Creator 5.5% Match Commission • 0x Play-Through');
  // 1099-NEC-eligible earnings include the custom-rate commission.
  assert.equal(creator.creatorCommissionsForYear(dbAfter, 'p_nova', 2026), 6.7);
  assert.equal(treasury.buildW9Tracker(dbAfter, NOW).find((row) => row.userId === 'p_nova').affiliateCommissions, 154.95);

  // Toggling OFF pauses the creator and revokes Complimentary Creator VIP for the demo profile,
  // without deleting history, referrals, commissions or 1099-NEC earnings.
  const ownBefore = freshDb();
  const off = creator.opSaveCreatorPartnerTerms(
    asRole(ownBefore, 'owner'),
    { userId: ownBefore.profile.id, isCreatorPartner: false, payoutPct: 2 },
    'Creator program ended',
    NOW + 30,
  );
  assert.equal(off.ok, true, off.error);
  const offPartner = creator.creatorPartnerForUser(off.next, off.next.profile.id);
  assert.equal(offPartner.status, 'paused');
  assert.equal(offPartner.complimentaryVip, false);
  assert.equal(offPartner.code, 'NEONPHANTOM');
  assert.equal(off.next.membership.active, false);
  assert.equal(creator.creatorReferredPlayers(off.next, off.next.profile.id).length, 4);
  assert.equal(creator.creatorCommissionsForYear(off.next, off.next.profile.id, 2026), 7);
  assert.equal(creator.referralTierForUser(off.next, off.next.profile.id).tier, 'free_locked');

  // Paid VIP survives toggling the complimentary creator grant OFF.
  const paidDb = creator.applyTestLoginPersona(freshDb(), 'vip', NOW);
  const paidOn = creator.opSaveCreatorPartnerTerms(
    asRole(paidDb, 'manager'),
    { userId: paidDb.profile.id, isCreatorPartner: true, payoutPct: 3 },
    'Creator + paid VIP',
    NOW + 40,
  );
  assert.equal(paidOn.ok, true, paidOn.error);
  // Existing paid membership is preserved while Creator Partner is ON.
  assert.equal(paidOn.next.membership.active, true);
  assert.equal(paidOn.next.membership.priceMonthly, 19.99);
  const paidOff = creator.opSaveCreatorPartnerTerms(
    asRole(paidOn.next, 'manager'),
    { userId: paidOn.next.profile.id, isCreatorPartner: false, payoutPct: 3 },
    'Creator ended, paid VIP kept',
    NOW + 50,
  );
  assert.equal(paidOff.ok, true, paidOff.error);
  assert.equal(paidOff.next.membership.active, true);
  assert.equal(paidOff.next.membership.plan, 'VIP Pass');

  // Toggling ON a regular non-creator auto-assigns a clean code and grants Complimentary Creator VIP.
  const promote = creator.opSaveCreatorPartnerTerms(
    asRole(freshDb(), 'manager'),
    { userId: 'p_shadow', username: 'ShadowStriker', isCreatorPartner: true, payoutPct: 2 },
    'New creator partner',
    NOW + 60,
  );
  assert.equal(promote.ok, true, promote.error);
  const shadow = creator.creatorPartnerForUser(promote.next, 'p_shadow');
  assert.equal(shadow.status, 'active');
  assert.equal(shadow.complimentaryVip, true);
  assert.equal(shadow.payoutPct, 2);
  assert.ok(shadow.code.length >= 3 && shadow.code.length <= 20);
  assert.equal(promote.next.auditLogs[0].actionType, 'CREATOR_PARTNER_UPDATED');

  // Switching personas restores each tier state correctly.
  const freeDb = creator.applyTestLoginPersona(freshDb(), 'free', NOW);
  assert.equal(creator.referralTierForUser(freeDb, freeDb.profile.id).tier, 'free_locked');
  const vipDb = creator.applyTestLoginPersona(freeDb, 'vip', NOW);
  assert.equal(creator.referralTierForUser(vipDb, vipDb.profile.id).tier, 'vip');
  const creatorDb = creator.applyTestLoginPersona(vipDb, 'creator', NOW);
  assert.equal(creator.referralTierForUser(creatorDb, creatorDb.profile.id).tier, 'creator_partner');
  assert.equal(creatorDb.membership.plan, 'Complimentary Creator VIP');
  assert.equal(creatorDb.membership.priceMonthly, 0);
});
