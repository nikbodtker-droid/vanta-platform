// Part 13 verification: three-stage Match Room timers + AI dispute window.
//   1) LIVE active gameplay has no 10:00 cutoff.
//   2) End-screen detection opens BLIND_SUBMISSION immediately (10:00 timer).
//   3) Both submit before 00:00 -> instant 2-of-3 consensus + payout.
//   4) One submitter + AI >= 0.92 at 00:00 -> instant payout (TIMEOUT_ONE_SUBMITTER).
//   5) Zero submissions + AI >= 0.92 at 00:00 -> AI_AUTO_SETTLED_GRACE (10:00).
//      - /watch + player view expose the AI-submitted score during the window.
//      - No dispute by 00:00 -> auto-finalize + payout.
//      - Dispute AI Score within 10:00 -> DISPUTED + Active Queue case with PNG +
//        10s clip + Staff-Only Dispute Link Card + support thread internal card.
//      - Dispute after 00:00 is rejected; low AI confidence still escalates.
export async function runPart13Checks({ db, asUser, ok, expectError, OWNER, SUPPORT, P1, P2 }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const num = (v) => (v === null || v === undefined ? v : Number(v));

  const H = {
    endScreen: 'fffffff1-0000-4000-8000-000000000001',
    both: 'fffffff1-0000-4000-8000-000000000002',
    one: 'fffffff1-0000-4000-8000-000000000003',
    graceDispute: 'fffffff1-0000-4000-8000-000000000004',
    graceLate: 'fffffff1-0000-4000-8000-000000000005',
    graceTie: 'fffffff1-0000-4000-8000-000000000006',
    live: 'fffffff1-0000-4000-8000-000000000007',
    low: 'fffffff1-0000-4000-8000-000000000008',
    pendingAi: 'fffffff1-0000-4000-8000-000000000009',
  };

  const newMatch = (id) =>
    db.query(
      `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
       values ($1, 'warzone', '1v1 Kill Race', 'live', 25, $2, $3)`,
      [id, P1, P2],
    );
  const openWarzone = (id) =>
    svc(async () =>
      q1(`select public.vision_open_settlement($1::jsonb) as r`, [
        JSON.stringify({
          match_type: 'H2H', h2h_match_id: id, game_id: 'warzone', primary_metric: 'kills',
          primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
        }),
      ]).then((r) => r.r),
    );
  const openBlind = (sid, slot = 'player1') =>
    svc(async () =>
      q1(`select public.vision_open_blind_submission($1, $2, 'end_of_match_screen') as r`, [sid, slot]).then((r) => r.r),
    );
  const finalize = (sid, slot, primary, dmg, conf, dmgConf, stats = {}) =>
    svc(async () =>
      q1(`select public.vision_finalize_player($1, $2, $3, $4, $5, $6, $7::jsonb) as r`, [
        sid, slot, primary, dmg, conf, dmgConf, JSON.stringify(stats),
      ]).then((r) => r.r),
    );
  const my = (uid, sid) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.get_my_blind_settlement($1) as r`, [sid]).then((r) => r.r),
    );
  const score = (uid, sid, mine, opp) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_score($1, $2, $3) as r`, [sid, mine, opp]).then((r) => r.r),
    );
  const disputeAi = (uid, sid, reason) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.dispute_ai_score($1, $2) as r`, [sid, reason]).then((r) => r.r),
    );
  const watch = async (scope) => q1(`select * from public.watch_match_states where scope_key = $1`, [scope]);
  const expireNow = (sid) =>
    svc(() => db.query(`update public.match_settlements set blind_deadline = now() - interval '1 second' where id = $1`, [sid]));
  const sweep = () => svc(async () => q1(`select public.expire_blind_settlements() as r`).then((r) => r.r));
  const addArtifact = (h2h, type, label, extra = {}) =>
    svc(async () =>
      q1(
        `insert into public.ai_evidence_artifacts
           (h2h_match_id, artifact_type, source, storage_bucket, storage_path, url, twitch_clip_id, video_seconds, mime_type, label, purge_after)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now() + interval '7 days') returning id`,
        [h2h, type, extra.source ?? 'ai_referee', extra.bucket ?? null, extra.path ?? null, extra.url ?? null,
          extra.clip ?? null, extra.seconds ?? null, extra.mime ?? null, label],
      ).then((r) => r.id),
    );

  // ---------- 1) Timer #1 LIVE: no 10:00 cutoff; end-screen opens Timer #2 ----------
  await newMatch(H.live);
  const oLive = await openWarzone(H.live);
  await svc(async () =>
    q1(`select public.vision_sync_watch_live($1, 'player1', 2, '{"damage":300}'::jsonb, 0.9, 1, true) as r`, [oLive.settlement_id]),
  );
  await svc(() => db.query(
    `update public.match_settlements set created_at = now() - interval '3 hours', updated_at = now() - interval '3 hours' where id = $1`,
    [oLive.settlement_id],
  ));
  const liveSweep = await sweep();
  const liveRow = await q1(`select status, winner_slot, escrow_locked, blind_deadline from public.match_settlements where id = $1`, [oLive.settlement_id]);
  const liveWatch = await watch(oLive.scope_key);
  ok('Timer #1: a LIVE match never gets a 10:00 cutoff (sweeper leaves it LIVE even after 3 hours)',
    liveRow.status === 'LIVE' && liveRow.blind_deadline === null && liveRow.winner_slot === null && liveRow.escrow_locked === true
    && liveWatch.status === 'LIVE' && liveSweep.grace === 0,
    JSON.stringify({ liveRow, liveSweep, liveWatch: liveWatch.status }));
  ok('anon/authenticated cannot call the end-screen opening RPC; service_role can',
    (await q1(`select has_function_privilege('anon', 'public.vision_open_blind_submission(uuid, text, text)', 'execute') as a, has_function_privilege('authenticated', 'public.vision_open_blind_submission(uuid, text, text)', 'execute') as b, has_function_privilege('service_role', 'public.vision_open_blind_submission(uuid, text, text)', 'execute') as c`)).a === false
    && (await q1(`select has_function_privilege('authenticated', 'public.vision_open_blind_submission(uuid, text, text)', 'execute') as b`)).b === false
    && (await q1(`select has_function_privilege('service_role', 'public.vision_open_blind_submission(uuid, text, text)', 'execute') as c`)).c === true);

  await newMatch(H.endScreen);
  const oEnd = await openWarzone(H.endScreen);
  const sidEnd = oEnd.settlement_id;
  const opened = await openBlind(sidEnd, 'player1');
  const endRow = await q1(`select status, blind_deadline, extract(epoch from (blind_deadline - now()))::numeric as ttl, escrow_locked, revealed_at from public.match_settlements where id = $1`, [sidEnd]);
  const endWatch = await watch(oEnd.scope_key);
  const submitAlerts = await q(
    `select user_id, milestone, title, deadline from public.player_match_alerts where settlement_id = $1 and milestone = 'BLIND_SUBMISSION' order by user_id`,
    [sidEnd],
  );
  ok('Timer #2: end-screen detection immediately opens BLIND_SUBMISSION with a 10:00 deadline (before any finalize)',
    opened.opened === true && opened.status === 'BLIND_SUBMISSION' && endRow.status === 'BLIND_SUBMISSION'
    && num(endRow.ttl) > 590 && num(endRow.ttl) <= 600 && endRow.escrow_locked === true && endRow.revealed_at === null,
    JSON.stringify({ opened, endRow }));
  ok('Timer #2: /watch is masked in BLIND_SUBMISSION and both players get "Match Ended — Submit Your Score"',
    endWatch.status === 'BLIND_SUBMISSION' && endWatch.masked === true && endWatch.player_1.primary_stat === null
    && submitAlerts.length === 2 && submitAlerts.every((a) => a.title === 'Match Ended — Submit Your Score' && a.deadline !== null),
    JSON.stringify({ watch: endWatch.status, alerts: submitAlerts }));
  const deadlineBefore = new Date(endRow.blind_deadline).getTime();
  const secondOpen = await openBlind(sidEnd, 'player2');
  const deadlineAfterSecond = new Date((await q1(`select blind_deadline from public.match_settlements where id = $1`, [sidEnd])).blind_deadline).getTime();
  ok('Timer #2: a second end-screen detection does not reset the 10:00 deadline',
    secondOpen.opened === false && secondOpen.status === 'BLIND_SUBMISSION' && deadlineAfterSecond === deadlineBefore);
  const fEnd1 = await finalize(sidEnd, 'player1', 12, 2100, 0.95, 0.95, { kills: 12, damage: 2100 });
  const deadlineAfterFinalize1 = new Date((await q1(`select blind_deadline from public.match_settlements where id = $1`, [sidEnd])).blind_deadline).getTime();
  ok('Timer #2: late AI finalize during BLIND_SUBMISSION records the reading without resetting the timer',
    fEnd1.status === 'BLIND_SUBMISSION' && fEnd1.player_1_finalized === true && deadlineAfterFinalize1 === deadlineBefore);
  const fEnd2 = await finalize(sidEnd, 'player2', 9, 1700, 0.94, 0.94, { kills: 9, damage: 1700 });
  const endSettle = await q1(`select status, ai_confidence, blind_deadline from public.match_settlements where id = $1`, [sidEnd]);
  ok('Timer #2: second finalize sets min confidence and keeps the same 10:00 deadline',
    fEnd2.status === 'BLIND_SUBMISSION' && num(endSettle.ai_confidence) === 0.94 && new Date(endSettle.blind_deadline).getTime() === deadlineBefore);
  const endMy = await my(P1, sidEnd);
  ok('Timer #2: entered numbers and AI reading stay hidden from each player while BLIND_SUBMISSION is open',
    endMy.status === 'BLIND_SUBMISSION' && endMy.ai_reading === null && endMy.opponent_submitted === false && endMy.can_submit_primary === true);

  // ---------- 2) Both submit before 00:00 -> instant consensus + payout ----------
  await newMatch(H.both);
  const oBoth = await openWarzone(H.both);
  const sidBoth = oBoth.settlement_id;
  await openBlind(sidBoth, 'player1');
  await finalize(sidBoth, 'player1', 9, 1600, 0.95, 0.95, { kills: 9, damage: 1600 });
  await finalize(sidBoth, 'player2', 6, 1200, 0.96, 0.96, { kills: 6, damage: 1200 });
  const beforeSecond = await score(P1, sidBoth, 9, 6);
  const wBothBefore = await watch(oBoth.scope_key);
  ok('Timer #2: one submission does not end the window early and stays masked',
    beforeSecond.status === 'BLIND_SUBMISSION' && beforeSecond.my_primary_submission !== null
    && beforeSecond.opponent_primary_submission === null && beforeSecond.ai_reading === null
    && wBothBefore.status === 'BLIND_SUBMISSION' && wBothBefore.masked === true);
  const bothResult = await score(P2, sidBoth, 6, 9);
  const bothRow = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, s.blind_deadline, s.revealed_at, m.status::text as mstatus, m.winner_id,
            (select count(*)::int from public.player_match_alerts where settlement_id = s.id and milestone = 'SETTLED') as settled_alerts
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $1`,
    [sidBoth],
  );
  const wBothAfter = await watch(oBoth.scope_key);
  ok('Timer #2: both submit before 00:00 -> instant 3-way consensus, timer stopped immediately and winner paid',
    bothResult.status === 'COMPLETED' && bothRow.status === 'COMPLETED' && bothRow.winner_slot === 'player1'
    && bothRow.resolution_rule === 'THREE_WAY_MATCH' && bothRow.escrow_locked === false && bothRow.blind_deadline === null
    && bothRow.revealed_at !== null && bothRow.mstatus === 'completed' && bothRow.winner_id === P1 && bothRow.settled_alerts === 2,
    JSON.stringify({ bothRow, bothResult }));
  ok('Timer #2: /watch reveals the verified score immediately after both submit',
    wBothAfter.status === 'COMPLETED' && wBothAfter.masked === false && wBothAfter.winner_slot === 'player1'
    && num(wBothAfter.player_1.primary_stat) === 9 && num(wBothAfter.player_2.primary_stat) === 6);

  // ---------- 2b) Both submit before the late AI summary reading arrives ----------
  await newMatch(H.pendingAi);
  const oPA = await openWarzone(H.pendingAi);
  const sidPA = oPA.settlement_id;
  await openBlind(sidPA, 'player1');
  const paFirst = await score(P1, sidPA, 9, 6);
  const paSecond = await score(P2, sidPA, 6, 9);
  const paWait = await q1(
    `select s.status, s.winner_slot, s.escrow_locked, s.blind_deadline, m.winner_id,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $2`,
    [H.pendingAi, sidPA],
  );
  const paWatchWait = await watch(oPA.scope_key);
  ok('Timer #2: both players submitting before the late AI reading stays BLIND_SUBMISSION (no false escalation, masked)',
    paFirst.status === 'BLIND_SUBMISSION' && paSecond.status === 'BLIND_SUBMISSION'
    && paWait.status === 'BLIND_SUBMISSION' && paWait.winner_slot === null && paWait.escrow_locked === true
    && paWait.blind_deadline !== null && paWait.winner_id === null && paWait.cases === 0
    && paWatchWait.status === 'BLIND_SUBMISSION' && paWatchWait.masked === true,
    JSON.stringify({ paFirst: paFirst.status, paSecond: paSecond.status, paWait }));
  const paAi1 = await finalize(sidPA, 'player1', 9, 1600, 0.95, 0.95, { kills: 9, damage: 1600 });
  const paMid = await q1(`select status, winner_slot from public.match_settlements where id = $1`, [sidPA]);
  ok('Timer #2: one late AI reading is still not enough to settle both-player consensus',
    paAi1.status === 'BLIND_SUBMISSION' && paMid.status === 'BLIND_SUBMISSION' && paMid.winner_slot === null);
  const paAi2 = await finalize(sidPA, 'player2', 6, 1200, 0.96, 0.96, { kills: 6, damage: 1200 });
  const paDone = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, s.blind_deadline, m.status::text as mstatus, m.winner_id,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $2`,
    [H.pendingAi, sidPA],
  );
  ok('Timer #2: the second AI reading arrives -> both-submit 3-way consensus settles and pays instantly with no dispute case',
    paAi2.status === 'COMPLETED' && paDone.status === 'COMPLETED' && paDone.winner_slot === 'player1'
    && paDone.resolution_rule === 'THREE_WAY_MATCH' && paDone.escrow_locked === false && paDone.blind_deadline === null
    && paDone.mstatus === 'completed' && paDone.winner_id === P1 && paDone.cases === 0
    && (await watch(oPA.scope_key)).status === 'COMPLETED' && (await watch(oPA.scope_key)).masked === false,
    JSON.stringify({ paAi2, paDone }));

  // ---------- 3) One submits, one stalls past 00:00, AI >= 0.92 agrees ----------
  await newMatch(H.one);
  const oOne = await openWarzone(H.one);
  const sidOne = oOne.settlement_id;
  await openBlind(sidOne, 'player1');
  await finalize(sidOne, 'player1', 8, 1300, 0.92, 0.92, { kills: 8, damage: 1300 });
  await finalize(sidOne, 'player2', 5, 1000, 0.92, 0.92, { kills: 5, damage: 1000 });
  await score(P1, sidOne, 8, 5);
  const oneStill = await q1(`select status, blind_deadline from public.match_settlements where id = $1`, [sidOne]);
  ok('Timer #2: one submitter waits the full 10:00 (not settled early)',
    oneStill.status === 'BLIND_SUBMISSION' && oneStill.blind_deadline !== null);
  await expireNow(sidOne);
  const oneSweep = await sweep();
  const oneDone = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, s.blind_deadline, m.status::text as mstatus, m.winner_id,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $2`,
    [H.one, sidOne],
  );
  ok('Timer #2: one submitter matching AI at exactly 0.92 settles at 00:00 and pays immediately (no grace window)',
    oneDone.status === 'COMPLETED' && oneDone.winner_slot === 'player1' && oneDone.resolution_rule === 'TIMEOUT_ONE_SUBMITTER'
    && oneDone.escrow_locked === false && oneDone.blind_deadline === null && oneDone.mstatus === 'completed'
    && oneDone.winner_id === P1 && oneDone.cases === 0 && oneSweep.completed >= 1,
    JSON.stringify({ oneDone, oneSweep }));

  // ---------- 4) Neither submits, AI >= 0.92 -> AI_AUTO_SETTLED_GRACE + dispute ----------
  await newMatch(H.graceDispute);
  const oGD = await openWarzone(H.graceDispute);
  const sidGD = oGD.settlement_id;
  await openBlind(sidGD, 'player1');
  await finalize(sidGD, 'player1', 11, 1900, 0.93, 0.93, { kills: 11, damage: 1900 });
  await finalize(sidGD, 'player2', 8, 1500, 0.93, 0.93, { kills: 8, damage: 1500 });
  const png = await addArtifact(H.graceDispute, 'screenshot', 'gamertag_scoreboard', {
    bucket: 'vision-evidence', path: `h2h/${H.graceDispute}/scoreboard.png`,
    url: `https://storage.test/vision-evidence/h2h/${H.graceDispute}/scoreboard.png`, mime: 'image/png',
  });
  const clip = await addArtifact(H.graceDispute, 'clip', 'ring_buffer_10s', {
    bucket: 'vision-evidence', path: `h2h/${H.graceDispute}/ring-10s.mp4`,
    url: `https://storage.test/vision-evidence/h2h/${H.graceDispute}/ring-10s.mp4`, seconds: 10, mime: 'video/mp4',
  });
  await expireNow(sidGD);
  const gdSweep = await sweep();
  const gdRow = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, s.blind_deadline,
            extract(epoch from (s.blind_deadline - now()))::numeric as ttl, s.metadata,
            m.status::text as mstatus, m.winner_id
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $1`,
    [sidGD],
  );
  const gdWatch = await watch(oGD.scope_key);
  const gdMy1 = await my(P1, sidGD);
  const gdMy2 = await my(P2, sidGD);
  const gdAlert = await q1(
    `select title, body, deadline, metadata from public.player_match_alerts where settlement_id = $1 and user_id = $2 and milestone = 'AI_AUTO_SUBMITTED'`,
    [sidGD, P1],
  );
  ok('Timer #3: zero submissions + AI >= 0.92 at 00:00 auto-submits and enters AI_AUTO_SETTLED_GRACE for 10:00',
    gdRow.status === 'AI_AUTO_SETTLED_GRACE' && gdRow.winner_slot === null && gdRow.resolution_rule === null
    && gdRow.escrow_locked === true && num(gdRow.ttl) > 590 && num(gdRow.ttl) <= 600 && gdRow.mstatus !== 'completed'
    && gdRow.winner_id === null && gdSweep.grace >= 1 && gdRow.metadata?.ai_auto_rule === 'TIMEOUT_AI_ONLY'
    && num(gdRow.metadata?.ai_auto_confidence) === 0.93,
    JSON.stringify({ gdRow, gdSweep }));
  ok('Timer #3: /watch exposes the AI-submitted score alongside the dispute window (unmasked, escrow locked)',
    gdWatch.status === 'AI_AUTO_SETTLED_GRACE' && gdWatch.masked === false && num(gdWatch.player_1.primary_stat) === 11
    && num(gdWatch.player_2.primary_stat) === 8 && gdWatch.winner_slot === null && gdWatch.escrow_locked === true
    && gdWatch.blind_deadline !== null);
  ok('Timer #3: both players see the AI-submitted score and can dispute during the window; both get the grace alert',
    gdMy1.status === 'AI_AUTO_SETTLED_GRACE' && gdMy1.ai_auto_submitted === true && gdMy1.can_dispute_ai_score === true
    && gdMy1.can_dispute === true && num(gdMy1.ai_reading?.player_1?.primary) === 11 && num(gdMy1.ai_reading?.player_2?.primary) === 8
    && gdMy2.can_dispute_ai_score === true && gdMy2.grace_deadline !== null
    && gdAlert?.title === 'AI Auto-Submitted Score — Dispute Window Open' && gdAlert?.deadline !== null,
    JSON.stringify({ gdMy1, gdAlert }));

  await expectError(
    () => disputeAi(OWNER, sidGD, 'Not a player in this match'),
    /NOT_PARTICIPANT/i,
    'Timer #3: a non-participant cannot call dispute_ai_score',
  );

  const disputed = await disputeAi(P2, sidGD, 'AI read the final kill count wrong');
  const caseId = disputed.dispute_case_id;
  const dsRow = await q1(
    `select s.status, s.dispute_case_id, s.legacy_dispute_id, s.escrow_locked, s.blind_deadline, m.status::text as mstatus, m.dispute_status, m.winner_id
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $1`,
    [sidGD],
  );
  const dsCase = await q1(
    `select c.status, c.case_type, c.priority, c.ai_confidence, c.claimed_score_a, c.claimed_score_b, c.reason, c.details, c.metadata,
            d.status::text as legacy_status, d.evidence_files, d.flagged_signals, d.vod_url
       from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.id = $1`,
    [caseId],
  );
  const dsWatch = await watch(oGD.scope_key);
  const dsMy = await my(P1, sidGD);
  ok('Timer #3: Dispute AI Score immediately freezes escrow and transitions the match to DISPUTED',
    disputed.status === 'DISPUTED' && dsRow.status === 'DISPUTED' && dsRow.escrow_locked === true
    && dsRow.dispute_case_id === caseId && Boolean(dsRow.legacy_dispute_id) && dsRow.mstatus === 'disputed'
    && dsRow.dispute_status === 'open' && dsRow.winner_id === null && dsWatch.status === 'DISPUTED'
    && dsWatch.masked === true && dsWatch.escrow_locked === true && dsMy.status === 'DISPUTED'
    && dsMy.dispute_case_id === caseId && dsMy.can_dispute_ai_score === false && dsMy.winner_slot === null,
    JSON.stringify({ disputed, dsRow, dsWatch: dsWatch.status, dsMy: { status: dsMy.status, can_dispute_ai_score: dsMy.can_dispute_ai_score } }));
  ok('Timer #3: Active Queue case opens as score_dispute/high with the AI score, confidence, file name, PNG and 10s clip',
    dsCase?.status === 'open' && dsCase?.case_type === 'score_dispute' && dsCase?.priority === 'high'
    && num(dsCase?.ai_confidence) === 0.93 && dsCase?.metadata?.reason_code === 'ai_score_dispute'
    && num(dsCase?.metadata?.ai_reading?.player1?.primary) === 11 && num(dsCase?.metadata?.ai_reading?.player2?.primary) === 8
    && Array.isArray(dsCase?.metadata?.evidence_artifacts) && dsCase.metadata.evidence_artifacts.length === 2
    && dsCase.metadata.evidence_artifacts.some((a) => a.id === png && a.artifact_type === 'screenshot' && String(a.storage_path).endsWith('scoreboard.png'))
    && dsCase.metadata.evidence_artifacts.some((a) => a.id === clip && a.artifact_type === 'clip' && String(a.storage_path).endsWith('ring-10s.mp4') && num(a.video_seconds) === 10)
    && dsCase?.legacy_status === 'open' && Array.isArray(dsCase?.evidence_files) && dsCase.evidence_files.length === 2
    && String(dsCase?.vod_url ?? '').includes('ring-10s.mp4'),
    JSON.stringify({ dsCase: { status: dsCase?.status, type: dsCase?.case_type, priority: dsCase?.priority, code: dsCase?.metadata?.reason_code, art: dsCase?.metadata?.evidence_artifacts?.length, legacy: dsCase?.legacy_status } }));

  const card = await q1(`select * from public.match_dispute_staff_cards where room_key = $1 and dispute_case_id = $2`, [`h2h:${H.graceDispute}`, caseId]);
  const ticket = await q1(`select * from public.support_tickets where status = 'open' and dedupe_key = $1`, [`match:${H.graceDispute}`]);
  const internalCardMsg = ticket
    ? await q1(`select body, is_internal from public.support_ticket_messages where ticket_id = $1 and is_internal = true and body like '%' || $2 || '%' limit 1`, [ticket.id, caseId])
    : null;
  const cardSeenByStaff = await asUser('authenticated', SUPPORT, async () =>
    q1(`select id, dispute_case_id, conflict_reason from public.match_dispute_staff_cards where id = $1`, [card?.id]),
  );
  const cardSeenByPlayer = await asUser('authenticated', P1, async () =>
    q1(`select id from public.match_dispute_staff_cards where id = $1`, [card?.id]),
  );
  ok('Timer #3: Staff-Only Dispute Link Card is inserted into the Private Match Chat room and linked to the case/ticket',
    Boolean(card) && card.dispute_case_id === caseId && card.match_id === H.graceDispute && card.source === 'score_conflict'
    && cardSeenByStaff?.dispute_case_id === caseId && cardSeenByPlayer?.id == null,
    JSON.stringify({ card: card?.id, ticket: ticket?.id, staff: cardSeenByStaff?.id, player: cardSeenByPlayer?.id }));
  ok('Timer #3: support thread opens with a staff-only internal card message for the dispute case',
    ticket?.status === 'open' && ticket?.dispute_case_id === caseId && ticket?.room_key === `h2h:${H.graceDispute}`
    && internalCardMsg?.is_internal === true && String(internalCardMsg?.body ?? '').includes(caseId),
    JSON.stringify({ ticket: ticket?.id, msg: internalCardMsg?.body }));

  const resolved = await svc(async () =>
    q1(`select public.staff_resolve_blind_settlement($1, 'player2', 'Clip confirms P2 won') as r`, [sidGD]).then((r) => r.r),
  );
  const resolvedRow = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, m.status::text as mstatus, m.winner_id,
            c.status as cstatus, c.resolution as cresolution, d.status::text as dstatus
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id
       left join public.dispute_cases c on c.id = s.dispute_case_id left join public.disputes d on d.id = s.legacy_dispute_id
      where s.id = $1`,
    [sidGD],
  );
  ok('Timer #3: staff can resolve the AI-score dispute case and pay the chosen winner',
    resolved.status === 'COMPLETED' && resolvedRow.status === 'COMPLETED' && resolvedRow.winner_slot === 'player2'
    && resolvedRow.resolution_rule === 'STAFF' && resolvedRow.escrow_locked === false && resolvedRow.mstatus === 'completed'
    && resolvedRow.winner_id === P2 && resolvedRow.cstatus === 'resolved' && resolvedRow.cresolution === 'award_player_b'
    && resolvedRow.dstatus === 'resolved' && (await watch(oGD.scope_key)).status === 'COMPLETED',
    JSON.stringify({ resolvedRow }));

  // ---------- 5) Dispute after 00:00 is rejected; sweeper auto-finalizes instead ----------
  await newMatch(H.graceLate);
  const oGL = await openWarzone(H.graceLate);
  const sidGL = oGL.settlement_id;
  await openBlind(sidGL, 'player1');
  await finalize(sidGL, 'player1', 7, 1100, 0.94, 0.94, { kills: 7, damage: 1100 });
  await finalize(sidGL, 'player2', 4, 800, 0.94, 0.94, { kills: 4, damage: 800 });
  await expireNow(sidGL);
  await sweep();
  await expireNow(sidGL);
  await expectError(
    () => disputeAi(P1, sidGL, 'Too late dispute'),
    /DISPUTE_WINDOW_CLOSED/i,
    'Timer #3: Dispute AI Score after 00:00 is rejected',
  );
  const lateSweep = await sweep();
  const glDone = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, m.status::text as mstatus, m.winner_id,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases,
            (select count(*)::int from public.match_dispute_staff_cards where room_key = $2) as cards
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $3`,
    [H.graceLate, `h2h:${H.graceLate}`, sidGL],
  );
  ok('Timer #3: no dispute before 00:00 -> sweeper auto-finalizes the AI score, releases payout and creates no case/card',
    lateSweep.completed >= 1 && glDone.status === 'COMPLETED' && glDone.winner_slot === 'player1'
    && glDone.resolution_rule === 'TIMEOUT_AI_ONLY' && glDone.escrow_locked === false && glDone.mstatus === 'completed'
    && glDone.winner_id === P1 && glDone.cases === 0 && glDone.cards === 0
    && (await watch(oGL.scope_key)).status === 'COMPLETED' && (await watch(oGL.scope_key)).masked === false,
    JSON.stringify({ glDone, lateSweep }));
  await expectError(
    () => disputeAi(P1, sidGL, 'Already finalized'),
    /DISPUTE_WINDOW_CLOSED|INVALID_STATE/i,
    'Timer #3: dispute_ai_score on an already finalized match is rejected',
  );

  // ---------- 6) AI tie at 00:00 is not auto-submitted as a winner ----------
  await newMatch(H.graceTie);
  const oGT = await openWarzone(H.graceTie);
  const sidGT = oGT.settlement_id;
  await openBlind(sidGT, 'player1');
  await finalize(sidGT, 'player1', 5, 900, 0.96, 0.96, { kills: 5, damage: 900 });
  await finalize(sidGT, 'player2', 5, 1100, 0.96, 0.96, { kills: 5, damage: 1100 });
  await expireNow(sidGT);
  await sweep();
  const gtRow = await q1(`select status, blind_deadline, winner_slot from public.match_settlements where id = $1`, [sidGT]);
  ok('Timer #3: a tied AI score at 00:00 goes to the configured tie-breaker/staff path, never AI_AUTO_SETTLED_GRACE',
    gtRow.status === 'TIEBREAKER_DAMAGE' && gtRow.blind_deadline !== null && gtRow.winner_slot === null,
    JSON.stringify(gtRow));

  // ---------- 7) Low AI confidence (< 0.92) at 00:00 still escalates to staff ----------
  await newMatch(H.low);
  const oLow = await openWarzone(H.low);
  const sidLow = oLow.settlement_id;
  await openBlind(sidLow, 'player1');
  await finalize(sidLow, 'player1', 6, 1000, 0.919, 0.919, { kills: 6, damage: 1000 });
  await finalize(sidLow, 'player2', 5, 800, 0.919, 0.919, { kills: 5, damage: 800 });
  await expireNow(sidLow);
  await sweep();
  const lowRow = await q1(
    `select s.status, s.winner_slot, s.escrow_locked, (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases
       from public.match_settlements s where s.id = $2`,
    [H.low, sidLow],
  );
  ok('Timer #2: zero submissions with AI confidence below 0.92 at 00:00 escalates to staff (no auto-submit)',
    lowRow.status === 'DISPUTED' && lowRow.winner_slot === null && lowRow.escrow_locked === true && lowRow.cases === 1,
    JSON.stringify(lowRow));
}
