// Part 4 verification: Staff Console upgrades on PGlite.
//   * staff_apply_ai_verdict (1-click AI verdict: H2H payout, bracket advance,
//     false-report strike, case resolution, audit log)
//   * staff_review_anti_cheat_signal (live queue review + audit log)
//   * owner_save_ocr_template (Owner-only visual AI Game Mapper templates on
//     existing games, percentage coordinates, versioning, audit log)
export async function runPart4Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const num = (v) => (v === null || v === undefined ? v : Number(v));

  await db.query(`update public.profiles set username = coalesce(nullif(username, ''), 'AlphaP4') where id = $1`, [P1]);
  await db.query(`update public.profiles set username = coalesce(nullif(username, ''), 'BravoP4') where id = $1`, [P2]);
  const prof = await q(`select id, username from public.profiles where id in ($1, $2)`, [P1, P2]);
  const U1 = prof.find((r) => r.id === P1)?.username;
  const U2 = prof.find((r) => r.id === P2)?.username;

  const newMatch = (id, game = 'warzone', fee = 25) =>
    db.query(
      `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
       values ($1, $2, 'AI Vision Part4', 'locked', $3, $4, $5)`,
      [id, game, fee, P1, P2],
    );
  const open = (payload) =>
    svc(async () => q1(`select public.vision_open_settlement($1::jsonb) as r`, [JSON.stringify(payload)]).then((r) => r.r));
  const openWarzone = (id, extra = {}) => open({
    match_type: 'H2H', h2h_match_id: id, game_id: 'warzone', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1', ...extra,
  });
  const finalize = (sid, slot, primary, dmg, conf, dmgConf, stats = {}) =>
    svc(async () => q1(
      `select public.vision_finalize_player($1, $2, $3, $4, $5, $6, $7::jsonb) as r`,
      [sid, slot, primary, dmg, conf, dmgConf, JSON.stringify(stats)],
    ).then((r) => r.r));
  const score = (uid, sid, mine, opp) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_score($1, $2, $3) as r`, [sid, mine, opp]).then((r) => r.r));
  const damage = (uid, sid, dmg) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_damage($1, $2) as r`, [sid, dmg]).then((r) => r.r));
  const dispute = (uid, sid, reason) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.dispute_blind_settlement($1, $2) as r`, [sid, reason]).then((r) => r.r));
  const apply = (uid, sid, reason) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.staff_apply_ai_verdict($1, $2) as r`, [sid, reason]).then((r) => r.r));
  const audit = (action, targetId) =>
    q1(`select * from public.staff_audit_logs where action_type = $1 and target_id = $2 order by id desc limit 1`, [action, String(targetId)]);

  // ---------- L1. Structure + permissions ----------
  for (const sig of [
    'public.staff_apply_ai_verdict(uuid, text)',
    'public.staff_review_anti_cheat_signal(uuid, text, text)',
    'public.staff_issue_false_report_strike(uuid, uuid, text)',
    'public.owner_save_ocr_template(text, jsonb, text)',
  ]) {
    const f = await q1(`select p.prosecdef, p.proacl::text as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.oid = $1::regprocedure`, [sig]);
    ok(`part4 function ${sig} exists SECURITY DEFINER and is executable by authenticated`, Boolean(f) && f.prosecdef === true && /authenticated=X/.test(f.acl || ''), JSON.stringify(f));
  }
  const helperAcl = await q1(`select p.proacl::text as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.oid = 'public._mapper_region(jsonb, integer)'::regprocedure`);
  ok('internal _mapper_region is not executable by anon/authenticated', !/anon=X|authenticated=X/.test(helperAcl?.acl || ''), helperAcl?.acl);
  const newPol = await q(`select count(*)::int as n from pg_policies where tablename = 'disputes' and cmd = 'SELECT'`);
  ok('existing disputes RLS policies remain intact', newPol[0].n >= 1);

  // ---------- L2. 1-Click AI verdict: H2H disagreement -> winner, payout, strike, audit ----------
  const H1 = 'eeeeeee1-0000-4000-8000-000000000001';
  await newMatch(H1, 'warzone', 25);
  const o1 = await openWarzone(H1);
  const sid1 = o1.settlement_id;
  await finalize(sid1, 'player1', 10, 1700, 0.95, 0.95, { kills: 10, damage: 1700 });
  await finalize(sid1, 'player2', 8, 1500, 0.94, 0.94, { kills: 8, damage: 1500 });
  await score(P1, sid1, 12, 8); // P1 claims 12-8 (P1 win)
  const s1b = await score(P2, sid1, 8, 9); // P2 claims P1 9 - P2 8 (P2 win) -> canonical (9, 8)
  ok('L2 setup: disagreeing blind submissions put the H2H settlement in DISPUTED', s1b.status === 'DISPUTED' && Boolean(s1b.dispute_case_id));

  await expectError(
    () => asUser('anon', null, () => db.query(`select public.staff_apply_ai_verdict($1, 'anon')`, [sid1])),
    /permission denied/i, 'anon cannot execute staff_apply_ai_verdict',
  );
  await expectError(() => apply(P1, sid1, 'player try'), /FORBIDDEN/i, 'player cannot apply an AI verdict');
  const v1 = await apply(MANAGER, sid1, 'AI OCR confirmed P1 10-8');
  ok('Manager 1-click AI verdict awards P1, completes STAFF settlement and returns the loser as liar',
    v1.status === 'COMPLETED' && v1.winner_slot === 'player1' && v1.resolution_rule === 'STAFF' && v1.ai_verdict_rule === 'AI_VERDICT'
    && v1.liar_slot === 'player2' && v1.strike_issued === true && v1.winner_username === U1 && num(v1.score_1) === 10 && num(v1.score_2) === 8
    && Boolean(v1.dispute_case_id) && Boolean(v1.audit_log_id));
  const row1 = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked,
            m.status::text as mstatus, m.winner_id,
            c.status as cstatus, c.resolution as cresolution, c.resolution_note as cnote, c.metadata as cmeta,
            d.status::text as dstatus, d.resolution::text as dresolution
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id
       left join public.dispute_cases c on c.id = s.dispute_case_id
       left join public.disputes d on d.id = s.legacy_dispute_id where s.id = $1`,
    [sid1],
  );
  ok('AI verdict settles escrow, marks the H2H match completed with P1 as winner and closes both case rows',
    row1.status === 'COMPLETED' && row1.winner_slot === 'player1' && row1.resolution_rule === 'STAFF' && row1.escrow_locked === false
    && row1.mstatus === 'completed' && row1.winner_id === P1
    && row1.cstatus === 'resolved' && row1.cresolution === 'award_player_a' && row1.cnote === 'AI OCR confirmed P1 10-8'
    && row1.cmeta?.ai_verdict_applied === true && row1.dstatus === 'resolved' && row1.dresolution === 'award_a');
  const strike1 = await q(`select player_id, strike_type, status, points, dispute_case_id, reason, metadata from public.player_dispute_strikes where h2h_match_id = $1`, [H1]);
  ok('a false_report strike is issued to the lying player (P2) with the verdict metadata',
    strike1.length === 1 && strike1[0].player_id === P2 && strike1[0].strike_type === 'false_report' && strike1[0].status === 'active'
    && strike1[0].dispute_case_id === v1.dispute_case_id && strike1[0].metadata?.rule === 'AI_VERDICT' && strike1[0].metadata?.liar_slot === 'player2');
  const audit1 = await audit('AI_VERDICT_APPLIED', sid1);
  ok('AI verdict writes to the existing staff Audit Log with actor, before and after state',
    audit1?.actor_id === MANAGER && audit1?.actor_role === 'manager' && audit1?.target_table === 'match_settlements'
    && audit1?.reason === 'AI OCR confirmed P1 10-8' && audit1?.before_state?.status === 'DISPUTED'
    && audit1?.after_state?.winner_slot === 'player1' && audit1?.after_state?.liar_slot === 'player2' && audit1?.after_state?.strike_issued === true);
  const ev1 = await q(`select event_type, actor from public.match_settlement_events where settlement_id = $1 and event_type = 'staff_ai_verdict_applied'`, [sid1]);
  ok('settlement event trail records staff_ai_verdict_applied', ev1.length === 1 && ev1[0].actor === MANAGER);
  await expectError(() => apply(MANAGER, sid1, 'again'), /INVALID_STATE/i, 'AI verdict cannot be applied twice (only DISPUTED)');
  ok('repeat apply did not duplicate the false_report strike', (await q1(`select count(*)::int as n from public.player_dispute_strikes where h2h_match_id = $1`, [H1])).n === 1);
  const watch1 = await q1(`select status, winner_slot, masked from public.watch_match_states where scope_key = $1`, [`h2h:${H1}`]);
  ok('watch projection reflects COMPLETED + winner after the AI verdict', watch1?.status === 'COMPLETED' && watch1?.winner_slot === 'player1' && watch1?.masked === false);

  // ---------- L3. Guard: low AI confidence + disagreeing players -> AI_VERDICT_UNAVAILABLE ----------
  const H2 = 'eeeeeee2-0000-4000-8000-000000000002';
  await newMatch(H2, 'warzone', 25);
  const o2 = await openWarzone(H2);
  const sid2 = o2.settlement_id;
  await finalize(sid2, 'player1', 20, 3000, 0.80, 0.80, { kills: 20, damage: 3000 });
  await finalize(sid2, 'player2', 18, 2500, 0.81, 0.81, { kills: 21, damage: 2600 });
  await score(P1, sid2, 20, 18);
  const s2b = await score(P2, sid2, 17, 19);
  ok('L3 setup: low-confidence disagreement opens DISPUTED', s2b.status === 'DISPUTED');
  await expectError(() => apply(SUPPORT, sid2, 'low conf'), /AI_VERDICT_UNAVAILABLE|manual staff ruling/i,
    'low AI confidence blocks 1-click apply (staff must rule manually)');
  const still2 = await q1(`select status, winner_slot, escrow_locked from public.match_settlements where id = $1`, [sid2]);
  ok('failed 1-click apply leaves settlement DISPUTED with escrow locked and no audit entry',
    still2.status === 'DISPUTED' && still2.winner_slot === null && still2.escrow_locked === true
    && (await q1(`select count(*)::int as n from public.staff_audit_logs where action_type = 'AI_VERDICT_APPLIED' and target_id = $1`, [sid2])).n === 0);
  // Staff resolve stays available as the manual path.
  const manual2 = await asUser('authenticated', SUPPORT, async () =>
    q1(`select public.staff_resolve_blind_settlement($1, 'player1', 'Manual VOD review') as r`, [sid2]).then((r) => r.r));
  ok('manual staff_resolve_blind_settlement still works after a blocked AI verdict', manual2.status === 'COMPLETED' && manual2.winner_slot === 'player1');

  // ---------- L4. 1-Click AI verdict on a Bracket Tournament damage tie-breaker ----------
  const T4 = 't_airef_p4_bracket';
  const bracket = [
    { id: 'semi1', round: 1, label: 'Semifinal 1', playerA: U1, playerB: U2, status: 'ready', feederA: null, feederB: null },
    { id: 'final', round: 2, label: 'Final', playerA: 'TBD', playerB: 'TBD', status: 'waiting',
      feederA: { matchId: 'semi1', take: 'winner' }, feederB: null },
  ];
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket)
     values ($1, 'AI Ref Part 4 Bracket', 'warzone', 10, 2, 2, now(), $2::jsonb)`,
    [T4, JSON.stringify(bracket)],
  );
  const oT = await open({
    match_type: 'TOURNAMENT', tournament_id: T4, tournament_match_id: 'semi1', game_id: 'warzone',
    primary_metric: 'kills', primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  const sidT = oT.settlement_id;
  ok('L4 setup: bracket settlement opens with both players resolved from the bracket', oT.status === 'PRE_MATCH' && oT.player_1_id === P1 && oT.player_2_id === P2);
  await finalize(sidT, 'player1', 10, 1800, 0.95, 0.95, { kills: 10, damage: 1800 });
  await finalize(sidT, 'player2', 10, 1600, 0.95, 0.96, { kills: 10, damage: 1600 });
  await score(P1, sidT, 10, 10);
  const tTie = await score(P2, sidT, 10, 10);
  ok('bracket tie after 3-way primary agreement enters TIEBREAKER_DAMAGE', tTie.status === 'TIEBREAKER_DAMAGE');
  await damage(P1, sidT, 1800);
  const dT = await dispute(P1, sidT, 'Opponent damage value is wrong');
  ok('player dispute during TIEBREAKER_DAMAGE escalates the bracket case to DISPUTED', dT.status === 'DISPUTED' && dT.escrow_locked === true);
  const vT = await apply(OWNER, sidT, '');
  const brT = await q1(`select bracket, status::text as status, champion from public.tournaments where id = $1`, [T4]);
  const semi1 = brT.bracket.find((m) => m.id === 'semi1');
  const finalT = brT.bracket.find((m) => m.id === 'final');
  ok('Owner 1-click AI verdict uses the damage tie-breaker reading (1800 > 1600) and advances P1 in the bracket final',
    vT.status === 'COMPLETED' && vT.winner_slot === 'player1' && vT.ai_verdict_rule === 'AI_VERDICT_DAMAGE'
    && semi1?.status === 'completed' && semi1?.winner === U1 && Number(semi1?.playerAScore) === 10 && Number(semi1?.playerBScore) === 10
    && finalT?.playerA === U1);
  ok('bracket verdict wrote the existing Audit Log (default reason + owner actor)', (await audit('AI_VERDICT_APPLIED', sidT))?.actor_id === OWNER
    && (await audit('AI_VERDICT_APPLIED', sidT))?.after_state?.ai_verdict_rule === 'AI_VERDICT_DAMAGE');
  ok('tie-break verdict with no contradictory damage submission issues no false_report strike', (await q1(`select count(*)::int as n from public.player_dispute_strikes where tournament_id = $1`, [T4])).n === 0);
  const caseT = await q1(`select status, resolution, tournament_id, tournament_match_id from public.dispute_cases where id = $1`, [vT.dispute_case_id]);
  ok('bracket DISPUTED case row is closed as resolved award_player_a', caseT?.status === 'resolved' && caseT?.resolution === 'award_player_a' && caseT?.tournament_match_id === 'semi1');

  // ---------- L4b. 1-Click AI verdict on a damage tie-breaker with BOTH damage submissions ----------
  const H3 = 'eeeeeee3-0000-4000-8000-000000000003';
  await newMatch(H3, 'warzone', 25);
  const o3 = await openWarzone(H3);
  const sid3 = o3.settlement_id;
  await finalize(sid3, 'player1', 10, 1800, 0.95, 0.95, { kills: 10, damage: 1800 });
  await finalize(sid3, 'player2', 10, 1600, 0.95, 0.96, { kills: 10, damage: 1600 });
  await score(P1, sid3, 10, 10);
  const tie3 = await score(P2, sid3, 10, 10);
  ok('L4b setup: tied primary enters TIEBREAKER_DAMAGE for the both-damage-submission test', tie3.status === 'TIEBREAKER_DAMAGE');
  await damage(P1, sid3, 1900); // contradicts AI damage 1800
  const d3 = await damage(P2, sid3, 2500); // P2 inflates Total Match Damage 1600 -> 2500
  ok('L4b setup: both contradictory damage submissions escalate the tie-breaker to DISPUTED', d3.status === 'DISPUTED');
  const v3 = await apply(SUPPORT, sid3, 'Damage tie-break: P2 inflated damage');
  const strike3 = await q(`select player_id, strike_type, status, metadata, reason from public.player_dispute_strikes where h2h_match_id = $1`, [H3]);
  ok('damage tie-breaker verdict detects the lying damage claimant (P2) from claim_damage and issues a false_report strike',
    v3.status === 'COMPLETED' && v3.winner_slot === 'player1' && v3.ai_verdict_rule === 'AI_VERDICT_DAMAGE'
    && v3.liar_slot === 'player2' && v3.strike_issued === true
    && strike3.length === 1 && strike3[0].player_id === P2 && strike3[0].strike_type === 'false_report' && strike3[0].status === 'active');
  const audit3 = await audit('AI_VERDICT_APPLIED', sid3);
  ok('damage tie-breaker audit before_state records both damage claims from claim_damage',
    audit3?.before_state?.submissions?.player1_damage === 1900 && audit3?.before_state?.submissions?.player2_damage === 2500);

  // ---------- L5. Live anti-cheat queue signal review ----------
  const sigId = await svc(async () => q1(
    `insert into public.anti_cheat_signals (h2h_match_id, player_id, player_slot, signal_type, severity, source, detail, evidence)
     values ($1, $2, 'player2', 'stream_offline', 'high', 'system', 'stream.offline received during the match', '{"offline_seconds": 45}'::jsonb) returning id`,
    [H1, P2],
  ).then((r) => r.id));
  const sigId2 = await svc(async () => q1(
    `insert into public.anti_cheat_signals (h2h_match_id, player_slot, signal_type, severity, source, detail)
     values ($1, 'player1', 'stream_interrupted', 'medium', 'system', 'Temporary stream interruption') returning id`,
    [H1],
  ).then((r) => r.id));
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.staff_review_anti_cheat_signal($1, 'confirmed', 'hack')`, [sigId])),
    /FORBIDDEN/i, 'player cannot review anti-cheat signals',
  );
  await expectError(
    () => asUser('authenticated', MANAGER, () => db.query(`select public.staff_review_anti_cheat_signal($1, 'bogus', 'nope')`, [sigId])),
    /INVALID_STATUS/i, 'invalid anti-cheat signal review status rejected',
  );
  const rev = await asUser('authenticated', SUPPORT, async () =>
    q1(`select public.staff_review_anti_cheat_signal($1, 'confirmed', 'Offline 45s confirmed from VOD') as r`, [sigId]).then((r) => r.r));
  const sigRow = await q1(`select status, resolved_by, resolved_at, resolution_note from public.anti_cheat_signals where id = $1`, [sigId]);
  ok('Support can confirm a stream.offline signal with a note (resolved_by/resolved_at set)',
    rev.status === 'confirmed' && sigRow.status === 'confirmed' && sigRow.resolved_by === SUPPORT && sigRow.resolved_at !== null
    && sigRow.resolution_note === 'Offline 45s confirmed from VOD' && rev.signal_type === 'stream_offline' && Boolean(rev.audit_log_id));
  const revAudit = await audit('ANTI_CHEAT_SIGNAL_REVIEWED', sigId);
  ok('anti-cheat signal review writes to the staff Audit Log', revAudit?.actor_id === SUPPORT && revAudit?.target_table === 'anti_cheat_signals'
    && revAudit?.before_state?.status === 'open' && revAudit?.after_state?.status === 'confirmed');
  const rev2 = await asUser('authenticated', MANAGER, async () =>
    q1(`select public.staff_review_anti_cheat_signal($1, 'dismissed', 'Brief reload, not an offense') as r`, [sigId2]).then((r) => r.r));
  ok('Manager can dismiss another signal', rev2.status === 'dismissed' && (await q1(`select status from public.anti_cheat_signals where id = $1`, [sigId2])).status === 'dismissed');
  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.staff_review_anti_cheat_signal('ffffffff-0000-4000-8000-000000000000', 'confirmed', 'nope')`)),
    /SIGNAL_NOT_FOUND/i, 'missing signal returns SIGNAL_NOT_FOUND',
  );

  // ---------- L5b. Manual false-report strike button ----------
  const caseManual = manual2.dispute_case_id ?? (await q1(`select dispute_case_id from public.match_settlements where id = $1`, [sid2])).dispute_case_id;
  ok('L5b setup: manual-resolved dispute case is available for the strike button', Boolean(caseManual));
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.staff_issue_false_report_strike($1, $2, 'player')`, [caseManual, P1])),
    /FORBIDDEN/i, 'player cannot issue a false-report strike',
  );
  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.staff_issue_false_report_strike($1, $2, 'outsider')`, [caseManual, OWNER])),
    /INVALID_PLAYER/i, 'strike refuses a player who is not a party in the case',
  );
  const strikeRes = await asUser('authenticated', SUPPORT, async () =>
    q1(`select public.staff_issue_false_report_strike($1, $2, 'Manual false report from chat log') as r`, [caseManual, P1]).then((r) => r.r));
  const strikeRes2 = await asUser('authenticated', SUPPORT, async () =>
    q1(`select public.staff_issue_false_report_strike($1, $2, 'Manual false report from chat log') as r`, [caseManual, P1]).then((r) => r.r));
  const manualStrikes = await q(`select id, player_id, strike_type, status from public.player_dispute_strikes where dispute_case_id = $1 and player_id = $2`, [caseManual, P1]);
  const strikeAudit = await audit('STRIKE_ISSUED', strikeRes.strike_id);
  ok('manual false-report strike button creates one active false_report strike and is idempotent on repeat click',
    strikeRes.strike_type === 'false_report' && strikeRes.status === 'active' && strikeRes2.strike_id === strikeRes.strike_id
    && manualStrikes.length === 1 && manualStrikes[0].player_id === P1 && manualStrikes[0].strike_type === 'false_report');
  ok('manual false-report strike writes STRIKE_ISSUED to the existing Audit Log',
    strikeAudit?.actor_id === SUPPORT && strikeAudit?.actor_role === 'support' && strikeAudit?.target_table === 'player_dispute_strikes'
    && strikeAudit?.reason === 'Manual false report from chat log' && strikeAudit?.after_state?.player_id === P1);

  // ---------- L6. Owner-only AI Game Mapper template save ----------
  const beforeGames = await q1(`select count(*)::int as n, md5(string_agg(id || ':' || name || ':' || slug || ':' || coalesce(gamertag_label, ''), '|' order by id)) as h from public.games_config`);
  const template = {
    frame_width: 1920, frame_height: 1080, source: 'live_sandbox',
    regions: [
      { metric: 'kills', anchor: 'gamertag_locked', scan: 'live', label: 'Kills', x: 0.80, y: 0.12, w: 0.08, h: 0.05 },
      { metric: 'damage', anchor: 'gamertag_locked', scan: 'scoreboard', label: 'Damage', x: 0.10, y: 0.55, w: 0.12, h: 0.04 },
      { metric: 'match_end', anchor: 'fixed', scan: 'live', label: 'Match End', x: 0.40, y: 0.80, w: 0.20, h: 0.08 },
    ],
  };
  for (const [label, uid] of [['Support', SUPPORT], ['Manager', MANAGER], ['Player', P1]]) {
    await expectError(
      () => asUser('authenticated', uid, () => db.query(`select public.owner_save_ocr_template('warzone', $1::jsonb, 'not owner')`, [JSON.stringify(template)])),
      /FORBIDDEN/i, `${label} cannot save AI Game Mapper templates (Owner only)`,
    );
  }
  await expectError(
    () => asUser('anon', null, () => db.query(`select public.owner_save_ocr_template('warzone', $1::jsonb, 'anon')`, [JSON.stringify(template)])),
    /permission denied/i, 'anon cannot execute owner_save_ocr_template',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select public.owner_save_ocr_template('not_a_real_game', $1::jsonb, 'x')`, [JSON.stringify(template)])),
    /GAME_NOT_FOUND/i, 'mapper refuses games that are not already configured',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select public.owner_save_ocr_template('warzone', '{"regions":[]}'::jsonb, 'x')`)),
    /REGIONS_REQUIRED/i, 'mapper refuses an empty stat box list',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select public.owner_save_ocr_template('warzone', '{"regions":[{"metric":"kills","x":0.1,"y":0.1,"w":0,"h":0.1}]}'::jsonb, 'x')`)),
    /INVALID_REGION/i, 'mapper refuses zero-size bounding boxes',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select public.owner_save_ocr_template('warzone', '{"regions":[{"metric":"kills","x":0.95,"y":0.1,"w":0.2,"h":0.1}]}'::jsonb, 'x')`)),
    /INVALID_REGION/i, 'mapper refuses boxes that extend outside the frame',
  );

  const saved = await asUser('authenticated', OWNER, async () =>
    q1(`select public.owner_save_ocr_template('warzone', $1::jsonb, 'Warzone visual boxes from live sandbox') as r`, [JSON.stringify(template)]).then((r) => r.r));
  ok('Owner save stores mapper templates for the existing game and reports 2 scanned rows',
    saved.ok === true && saved.game_id === 'warzone' && saved.region_count === 3 && saved.saved?.length === 2 && Boolean(saved.audit_log_id));
  const rows = await q(`select name, version, hud_type, frame_width, frame_height, regions, preprocessing, is_active, created_by
    from public.game_ocr_templates where game_id = 'warzone' and is_active = true order by hud_type`);
  const liveRow = rows.find((r) => r.hud_type === 'kills');
  const summaryRow = rows.find((r) => r.hud_type === 'scoreboard');
  ok('mapper creates one active live row (kills + match_end) and one active scoreboard row (summary)',
    liveRow?.name === 'vanta-mapper-kills' && liveRow?.version === 1 && liveRow?.frame_width === 1920 && liveRow?.frame_height === 1080
    && summaryRow?.name === 'vanta-mapper-scoreboard' && summaryRow?.version === 1 && liveRow?.created_by === OWNER);
  const liveRegions = liveRow?.regions || [];
  const killsBox = liveRegions.find((r) => r.field === 'kills');
  const endBox = liveRegions.find((r) => r.field === 'match_end');
  ok('mapper regions convert to normalized + percentage coordinates with role/field/parser metadata for the CV worker',
    liveRegions.length === 2 && liveRegions.every((r) => r.role === 'live' && r.mapper === true) && killsBox?.row_locked === true
    && num(killsBox?.x_pct) === 80 && num(killsBox?.y_pct) === 12 && num(killsBox?.w_pct) === 8 && num(killsBox?.h_pct) === 5
    && num(killsBox?.x) === 0.8 && killsBox?.parser === 'int' && killsBox?.preprocess?.scale === 3
    && endBox?.anchor === 'fixed' && endBox?.parser === 'presence' && endBox?.row_locked === false);
  const summaryRegions = summaryRow?.regions || [];
  ok('scoreboard box is stored as role summary with final=true and gamertag row lock metadata',
    summaryRegions.length === 1 && summaryRegions[0].role === 'summary' && summaryRegions[0].field === 'damage' && summaryRegions[0].final === true
    && summaryRegions[0].row_locked === true && num(summaryRegions[0].x_pct) === 10 && num(summaryRegions[0].y_pct) === 55);
  ok('mapper metadata identifies the saving Owner, source and frame size', liveRow?.preprocessing?.mapper?.saved_by === OWNER
    && liveRow?.preprocessing?.mapper?.source === 'live_sandbox' && liveRow?.preprocessing?.mapper?.frame_width === 1920);
  const auditM = await audit('OCR_TEMPLATE_SAVED', 'warzone');
  ok('every mapper save writes the existing Audit Log with before/after active template snapshots',
    auditM?.actor_id === OWNER && auditM?.actor_role === 'owner' && auditM?.target_table === 'game_ocr_templates'
    && auditM?.reason === 'Warzone visual boxes from live sandbox' && Array.isArray(auditM?.after_state)
    && auditM.after_state.some((r) => r.name === 'vanta-mapper-kills') && auditM.after_state.some((r) => r.name === 'vanta-mapper-scoreboard')
    && Array.isArray(auditM?.before_state));
  const afterGames = await q1(`select count(*)::int as n, md5(string_agg(id || ':' || name || ':' || slug || ':' || coalesce(gamertag_label, ''), '|' order by id)) as h from public.games_config`);
  ok('AI Game Mapper never creates or alters games_config rows', afterGames.n === beforeGames.n && afterGames.h === beforeGames.h, JSON.stringify({ beforeGames, afterGames }));

  // Re-save: version increments, one active row per (game_id, hud_type), only game_id warzone affected.
  // 'rank' maps to the CV worker field 'placement', 'objectives' maps to 'contracts'.
  const template2 = {
    frame_width: 1920, frame_height: 1080, source: 'upload',
    regions: [
      { metric: 'rank', anchor: 'fixed', scan: 'scoreboard', label: 'Placement', x: 0.70, y: 0.20, w: 0.10, h: 0.05 },
      { metric: 'objectives', anchor: 'gamertag_locked', scan: 'scoreboard', label: 'Contracts', x: 0.60, y: 0.20, w: 0.08, h: 0.05 },
    ],
  };
  const saved2 = await asUser('authenticated', OWNER, async () =>
    q1(`select public.owner_save_ocr_template('warzone', $1::jsonb, 'Replaced with placement box') as r`, [JSON.stringify(template2)]).then((r) => r.r));
  const afterRows = await q(`select name, version, hud_type, regions, is_active from public.game_ocr_templates where game_id = 'warzone' order by hud_type, version`);
  const activeKills = afterRows.filter((r) => r.is_active && r.hud_type === 'kills');
  const activeSummary = afterRows.filter((r) => r.is_active && r.hud_type === 'scoreboard');
  const summaryFields = (activeSummary[0]?.regions || []).map((r) => r.field).sort();
  ok('re-saving increments the edited template version, maps rank→placement and objectives→contracts, and keeps one active row per (game_id, hud_type)',
    saved2.region_count === 2 && activeKills.length === 1 && activeKills[0].version === 1 && activeKills[0].regions?.[0]?.field === 'kills'
    && activeSummary.length === 1 && activeSummary[0].version === 2
    && JSON.stringify(summaryFields) === JSON.stringify(['contracts', 'placement']),
    JSON.stringify({ activeKills: activeKills.map((r) => [r.version, r.regions?.[0]?.field]), activeSummary: activeSummary.map((r) => [r.version, (r.regions || []).map((x) => x.field)]), all: afterRows.map((r) => [r.hud_type, r.version, r.is_active]) }));
  const auditM2 = await audit('OCR_TEMPLATE_SAVED', 'warzone');
  const auditM2Entry = auditM2?.after_state?.find((r) => r.name === 'vanta-mapper-scoreboard');
  ok('second save logs a second immutable audit entry', auditM2?.id !== auditM?.id && auditM2?.reason === 'Replaced with placement box' && auditM2Entry?.version === 2
    && (auditM2Entry?.regions || []).some((r) => r.field === 'placement') && (auditM2Entry?.regions || []).some((r) => r.field === 'contracts'));
  const gameTemplates = await q(`select id, name, regions from public.game_ocr_templates where is_active = true and game_id = 'warzone'`);
  ok('stored rows are visible to the Owner through existing staff RLS', await asUser('authenticated', OWNER, async () => (await q(`select count(*)::int as n from public.game_ocr_templates where game_id = 'warzone' and is_active = true`))[0].n === gameTemplates.length));
}
