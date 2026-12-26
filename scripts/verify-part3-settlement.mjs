// Part 3 verification (Module D live watch projection + Module E blind settlement,
// 3-way fact-check, tie-breakers, H2H payout + bracket advancement) on PGlite.
// Imported by scripts/verify-ai-referee-migration.mjs after the Part 1/2 sections.
export async function runPart3Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];

  const H = {
    rule1: 'ddddddd1-0000-4000-8000-000000000001',
    rule2: 'ddddddd2-0000-4000-8000-000000000002',
    low: 'ddddddd3-0000-4000-8000-000000000003',
    manual: 'ddddddd4-0000-4000-8000-000000000004',
    timeoutOne: 'ddddddd5-0000-4000-8000-000000000005',
    timeoutAi: 'ddddddd6-0000-4000-8000-000000000006',
    timeoutLow: 'ddddddd7-0000-4000-8000-000000000007',
    timeoutMismatch: 'ddddddd8-0000-4000-8000-000000000008',
    disconnect: 'ddddddd9-0000-4000-8000-000000000009',
    sports: 'dddddd10-0000-4000-8000-000000000010',
    pause: 'dddddd11-0000-4000-8000-000000000011',
  };
  const T3 = 't_airef_p3_bracket';
  const T4 = 't_airef_p3_pause';

  // Deterministic usernames so bracket payload name resolution can be exercised.
  await db.query(`update public.profiles set username = coalesce(nullif(username, ''), 'AlphaP3') where id = $1`, [P1]);
  await db.query(`update public.profiles set username = coalesce(nullif(username, ''), 'BravoP3') where id = $1`, [P2]);
  const prof = await q(`select id, username from public.profiles where id in ($1, $2)`, [P1, P2]);
  const U1 = prof.find((r) => r.id === P1)?.username;
  const U2 = prof.find((r) => r.id === P2)?.username;

  const newMatch = (id, game) =>
    db.query(
      `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
       values ($1, $2, 'AI Vision Test', 'locked', 25, $3, $4)`,
      [id, game, P1, P2],
    );
  const open = (payload) =>
    svc(async () => q1(`select public.vision_open_settlement($1::jsonb) as r`, [JSON.stringify(payload)]).then((r) => r.r));
  const syncLive = (sid, slot, primary, secondary, conf, latency) =>
    svc(async () =>
      q1(
        `select public.vision_sync_watch_live($1, $2, $3, $4::jsonb, $5, $6, true) as r`,
        [sid, slot, primary, JSON.stringify(secondary ?? {}), conf, latency],
      ).then((r) => r.r),
    );
  const finalize = (sid, slot, primary, dmg, conf, dmgConf, stats = {}) =>
    svc(async () =>
      q1(
        `select public.vision_finalize_player($1, $2, $3, $4, $5, $6, $7::jsonb) as r`,
        [sid, slot, primary, dmg, conf, dmgConf, JSON.stringify(stats)],
      ).then((r) => r.r),
    );
  const my = (uid, sid) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.get_my_blind_settlement($1) as r`, [sid]).then((r) => r.r),
    );
  const score = (uid, sid, mine, opp) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_score($1, $2, $3) as r`, [sid, mine, opp]).then((r) => r.r),
    ).catch((e) => { throw new Error(`${e.message} [submit_blind_score uid=${uid} sid=${sid}]`); });
  const damage = (uid, sid, dmg) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_damage($1, $2) as r`, [sid, dmg]).then((r) => r.r),
    ).catch((e) => { throw new Error(`${e.message} [submit_blind_damage uid=${uid} sid=${sid}]`); });
  const dispute = (uid, sid, reason) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.dispute_blind_settlement($1, $2) as r`, [sid, reason]).then((r) => r.r),
    );
  const watch = async (scope) => q1(`select * from public.watch_match_states where scope_key = $1`, [scope]);
  const expireNow = (sid) =>
    svc(() => db.query(`update public.match_settlements set blind_deadline = now() - interval '1 second' where id = $1`, [sid]));
  const num = (v) => (v === null || v === undefined ? v : Number(v));

  // ---------- K1. Structure, RLS and Realtime publication ----------
  for (const t of ['match_settlements', 'blind_submissions', 'match_settlement_events', 'watch_match_states']) {
    const r = await q1(
      `select c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = $1`,
      [t],
    );
    ok(`part3 table ${t} exists with RLS enabled`, r?.relrowsecurity === true);
  }
  const watchCols = (await q(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'watch_match_states'`)).map((r) => r.column_name);
  ok(
    'watch_match_states has the Module D protocol columns',
    ['match_id', 'match_type', 'status', 'sync_latency_sec', 'player_1', 'player_2', 'masked', 'winner_slot',
      'resolution_rule', 'round_no', 'overtime_round', 'blind_deadline', 'escrow_locked', 'tournament_id', 'updated_at']
      .every((c) => watchCols.includes(c)),
  );
  const artCols = (await q(`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'ai_evidence_artifacts'`)).map((r) => r.column_name);
  ok('ai_evidence_artifacts gains purge_after + purged_at', artCols.includes('purge_after') && artCols.includes('purged_at'));
  const pub = await q1(
    `select count(*)::int as n from pg_publication_rel pr
       join pg_class c on c.oid = pr.prrelid join pg_publication p on p.oid = pr.prpubid
      where p.pubname = 'supabase_realtime' and c.relname = 'watch_match_states'`,
  );
  ok('watch_match_states is in the supabase_realtime publication', pub?.n === 1, `count=${pub?.n}`);
  const watchPolicies = await q(`select policyname, roles::text as roles from pg_policies where tablename = 'watch_match_states'`);
  ok('watch_match_states has a public SELECT-only RLS policy', watchPolicies.length === 1 && watchPolicies[0].roles.includes('anon') && watchPolicies[0].roles.includes('authenticated'));
  const settlePolicies = await q(`select count(*)::int as n from pg_policies where tablename = 'match_settlements' and cmd = 'SELECT'`);
  ok('match_settlements exposes only staff SELECT policy', settlePolicies[0].n === 1);
  const blindPolicies = await q(`select count(*)::int as n from pg_policies where tablename = 'blind_submissions'`);
  ok('blind_submissions has own-row + staff SELECT policies', blindPolicies[0].n === 2);

  // ---------- K2. Rule 1 (3-way) + battle damage tie-breaker + watch masking ----------
  await newMatch(H.rule1, 'warzone');
  const oA = await open({
    match_type: 'H2H', h2h_match_id: H.rule1, game_id: 'warzone', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
    twitch_login_1: 'alpha_tv', twitch_login_2: 'bravo_tv',
  });
  const sidA = oA.settlement_id;
  ok('vision_open_settlement opens a PRE_MATCH H2H settlement', oA.status === 'PRE_MATCH' && Boolean(sidA) && oA.scope_key === `h2h:${H.rule1}`);
  let wA = await watch(oA.scope_key);
  ok('watch projection starts PRE_MATCH with gamertags, match_type H2H and null stats',
    wA?.status === 'PRE_MATCH' && wA?.match_type === 'H2H' && wA?.match_id === H.rule1 && wA?.masked === false
    && Boolean(wA?.player_1?.gamertag) && wA?.player_1?.points_calculated === null && wA?.player_1?.twitch_login === 'alpha_tv'
    && wA?.game_title === 'Call of Duty: Warzone');

  const liveA = await syncLive(sidA, 'player1', 7, { damage: 900, placement: 2 }, 0.91, 1.25);
  wA = await watch(oA.scope_key);
  ok('live sync moves /watch to LIVE with primary_stat, secondary_stats and sync_latency_sec',
    liveA.status === 'LIVE' && wA.status === 'LIVE' && num(wA.player_1.primary_stat) === 7 && num(wA.player_1.points_calculated) === 7
    && wA.player_1.secondary_stats.damage === 900 && wA.player_1.is_live === true && num(wA.sync_latency_sec) === 1.25
    && wA.player_1.stat_label === 'KILLS');
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.vision_sync_watch_live($1, 'player1', 5, '{}'::jsonb, 0.9, 0.5, true)`, [sidA])),
    /FORBIDDEN|permission denied/i, 'authenticated player cannot call vision_sync_watch_live',
  );

  await finalize(sidA, 'player1', 10, 1800, 0.95, 0.96, { kills: 10, damage: 1800, placement: 1 });
  const fA2 = await finalize(sidA, 'player2', 10, 1600, 0.93, 0.94, { kills: 10, damage: 1600, placement: 1 });
  const ttlA = await q1(`select extract(epoch from (blind_deadline - now()))::numeric as ttl, round_no, overtime_round, escrow_locked, ai_confidence, ai_damage_confidence from public.match_settlements where id = $1`, [sidA]);
  ok('finalizing both players opens BLIND_SUBMISSION with a 10-minute deadline',
    fA2.status === 'BLIND_SUBMISSION' && ttlA.ttl > 590 && ttlA.ttl <= 600 && ttlA.round_no === 0 && ttlA.overtime_round === 0 && ttlA.escrow_locked === true);
  ok('AI consensus confidence is the minimum of both slot confidences', num(ttlA.ai_confidence) === 0.93 && num(ttlA.ai_damage_confidence) === 0.94);

  wA = await watch(oA.scope_key);
  ok('watch row masks final numbers on BLIND_SUBMISSION (Pending Verification)',
    wA.status === 'BLIND_SUBMISSION' && wA.masked === true && wA.blind_deadline !== null
    && wA.player_1.primary_stat === null && wA.player_1.points_calculated === null && wA.player_2.primary_stat === null
    && wA.player_2.points_calculated === null && Object.keys(wA.player_1.secondary_stats).length === 0
    && Object.keys(wA.player_2.secondary_stats).length === 0 && wA.player_1.is_live === false
    && wA.player_1.ocr_confidence === null && wA.player_2.ocr_confidence === null);

  const anonWatch = await asUser('anon', null, async () => q1(`select status, masked from public.watch_match_states where scope_key = $1`, [oA.scope_key]));
  ok('anon can read the public watch projection', anonWatch?.status === 'BLIND_SUBMISSION' && anonWatch?.masked === true);
  await expectError(
    () => asUser('anon', null, () => db.query(`update public.watch_match_states set status = 'COMPLETED' where scope_key = $1`, [oA.scope_key])),
    /permission denied|row-level security/i, 'anon cannot write the public watch projection',
  );
  const p1Sett = await asUser('authenticated', P1, async () => q(`select id from public.match_settlements where id = $1`, [sidA]));
  ok('players cannot read match_settlements directly (RPC only)', p1Sett.length === 0);
  const staffSett = await asUser('authenticated', MANAGER, async () => q(`select id from public.match_settlements where id = $1`, [sidA]));
  ok('staff with disputes.view can read match_settlements', staffSett.length === 1);

  const mA1 = await my(P1, sidA);
  ok('P1 sees an open blind window with no AI reading or opponent data',
    mA1.status === 'BLIND_SUBMISSION' && mA1.can_submit_primary === true && mA1.ai_reading === null
    && mA1.opponent_primary_submission === null && mA1.my_primary_submission === null && mA1.opponent_submitted === false);
  const sA1 = await score(P1, sidA, 10, 10);
  ok('P1 blind score is stored while the opponent is still pending and AI stays hidden',
    sA1.my_primary_submission?.my_score === 10 && sA1.my_primary_submission?.opp_score === 10
    && sA1.my_primary_submission?.player_1_score === 10 && sA1.my_primary_submission?.player_2_score === 10
    && sA1.opponent_submitted === false && sA1.ai_reading === null);
  const p1Blind = await asUser('authenticated', P1, async () => q(`select player_slot from public.blind_submissions where settlement_id = $1`, [sidA]));
  ok('P1 can read only their own blind_submissions row via RLS', p1Blind.length === 1 && p1Blind[0].player_slot === 'player1');
  const mA2 = await my(P2, sidA);
  ok('P2 cannot see P1 submitted score or AI reading before submitting',
    mA2.opponent_submitted === true && mA2.opponent_primary_submission === null && mA2.my_primary_submission === null && mA2.ai_reading === null);
  const staffBlind = await asUser('authenticated', MANAGER, async () => q(`select count(*)::int as n from public.blind_submissions where settlement_id = $1`, [sidA]));
  ok('staff with disputes.view can read both blind_submissions rows', staffBlind[0].n === 1);

  const sA2 = await score(P2, sidA, 10, 10);
  ok('tied 3-way consensus (Player A == Player B == AI) transitions battle game to TIEBREAKER_DAMAGE',
    sA2.status === 'TIEBREAKER_DAMAGE' && sA2.can_submit_damage === true && sA2.can_submit_primary === false
    && sA2.my_primary_submission?.my_score === 10 && sA2.opponent_primary_submission?.player_1_score === 10
    && sA2.winner_slot === null && num(sA2.ai_reading?.confidence) === 0.93);
  wA = await watch(oA.scope_key);
  ok('TIEBREAKER_DAMAGE stays masked on /watch with a fresh 10-minute deadline and locked escrow',
    wA.status === 'TIEBREAKER_DAMAGE' && wA.masked === true && wA.player_1.primary_stat === null
    && wA.escrow_locked === true && wA.blind_deadline !== null && wA.tie_breaker_kind === 'battle_damage');

  const dA1 = await damage(P1, sidA, 1800);
  ok('P1 damage entry is stored while P2 damage and AI damage stay hidden',
    dA1.my_damage_submission?.damage === 1800 && dA1.opponent_damage_submission === null
    && dA1.opponent_damage_submitted === false && dA1.ai_reading?.player_1?.damage === null && dA1.ai_reading?.player_2?.damage === null);
  const mA2d = await my(P2, sidA);
  ok('P2 cannot see P1 damage entry or AI Total Damage before submitting',
    mA2d.opponent_damage_submitted === true && mA2d.opponent_damage_submission === null
    && mA2d.ai_reading?.player_1?.damage === null && mA2d.ai_reading?.damage_confidence === null);
  const dA2 = await damage(P2, sidA, 1600);
  ok('3-way damage consensus awards the win to the higher verified Total Damage',
    dA2.status === 'COMPLETED' && dA2.winner_slot === 'player1' && dA2.resolution_rule === 'THREE_WAY_MATCH'
    && dA2.my_damage_submission?.damage === 1600 && dA2.opponent_damage_submission?.damage === 1800
    && num(dA2.ai_reading?.player_1?.damage) === 1800 && num(dA2.ai_reading?.player_2?.damage) === 1600);
  const afterA = await q1(
    `select m.status::text as mstatus, m.winner_id, s.status, s.winner_slot, s.resolution_rule, s.escrow_locked,
            (select count(*)::int from public.player_dispute_strikes where h2h_match_id = $1) as strikes,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases,
            (select count(*)::int from public.match_settlement_events where settlement_id = $2) as events
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $2`,
    [H.rule1, sidA],
  );
  ok('Rule 1 H2H settles through the existing _settle_app_match wallet payout flow',
    afterA.status === 'COMPLETED' && afterA.winner_id === P1 && afterA.mstatus === 'completed' && afterA.escrow_locked === false && afterA.resolution_rule === 'THREE_WAY_MATCH');
  ok('clean 3-way settlement logs no strike and no dispute case', afterA.strikes === 0 && afterA.cases === 0);
  const evA = await q(`select distinct event_type from public.match_settlement_events where settlement_id = $1`, [sidA]);
  const evTypes = evA.map((r) => r.event_type);
  ok('settlement audit trail records open/live/blind/tiebreak/damage/complete events',
    ['opened', 'live', 'blind_submission_open', 'tiebreaker_damage_required', 'damage_submitted', 'completed'].every((e) => evTypes.includes(e)) && afterA.events >= 6);
  wA = await watch(oA.scope_key);
  ok('watch row reveals verified scores, confidence and winner when COMPLETED',
    wA.status === 'COMPLETED' && wA.masked === false && wA.winner_slot === 'player1'
    && num(wA.player_1.primary_stat) === 10 && num(wA.player_2.primary_stat) === 10
    && num(wA.player_1.ocr_confidence) === 0.95 && num(wA.player_2.ocr_confidence) === 0.93);

  // ---------- K3. Rule 2 (2-of-3 consensus), false-report strike, auto-resolved case ----------
  const openWarzone = (id, extra = {}) => open({
    match_type: 'H2H', h2h_match_id: id, game_id: 'warzone', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1', ...extra,
  });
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

  await newMatch(H.rule2, 'warzone');
  const oB = await openWarzone(H.rule2);
  const sidB = oB.settlement_id;
  const pngB = await addArtifact(H.rule2, 'screenshot', 'gamertag_scoreboard', {
    bucket: 'vision-evidence', path: `h2h/${H.rule2}/scoreboard.png`, url: `https://storage.test/vision-evidence/h2h/${H.rule2}/scoreboard.png`, mime: 'image/png',
  });
  const clipB = await addArtifact(H.rule2, 'clip', 'ring_buffer_10s', {
    bucket: 'vision-evidence', path: `h2h/${H.rule2}/ring-10s.mp4`, url: `https://storage.test/vision-evidence/h2h/${H.rule2}/ring-10s.mp4`, seconds: 10, mime: 'video/mp4',
  });
  const twitchB = await addArtifact(H.rule2, 'clip', 'backup_twitch_clip', {
    source: 'twitch_helix', clip: 'ClipP3Backup', url: 'https://clips.twitch.tv/ClipP3Backup',
  });
  ok('evidence locker rows (PNG + 10s MP4 + Twitch clip) insert with a 7-day purge_after', Boolean(pngB && clipB && twitchB));
  await syncLive(sidB, 'player1', 14, { damage: 2000 }, 0.95, 0.7);
  await finalize(sidB, 'player1', 14, 2000, 0.95, 0.95, { kills: 14, damage: 2000 });
  await finalize(sidB, 'player2', 11, 1900, 0.95, 0.95, { kills: 11, damage: 1900 });
  await score(P1, sidB, 14, 11);
  const bP2Hidden = await my(P2, sidB);
  ok('P2 still cannot see P1 submission or AI reading before submitting (Rule 2 path)', bP2Hidden.opponent_submitted === true && bP2Hidden.opponent_primary_submission === null && bP2Hidden.ai_reading === null);
  const sB2 = await score(P2, sidB, 12, 14);
  ok('Rule 2: players disagree, one matches AI (confidence >= 0.92) -> 2-of-3 settles in winner favour',
    sB2.status === 'COMPLETED' && sB2.winner_slot === 'player1' && sB2.resolution_rule === 'TWO_OF_THREE_AI'
    && sB2.opponent_primary_submission?.player_1_score === 14 && sB2.opponent_primary_submission?.player_2_score === 11
    && num(sB2.ai_reading?.player_1?.primary) === 14 && num(sB2.ai_reading?.player_2?.primary) === 11);
  const caseB = await q1(
    `select c.id, c.status, c.resolution, c.resolution_note, c.legacy_dispute_id, c.ai_confidence, c.claimed_score_a, c.claimed_score_b,
            c.metadata, d.status::text as legacy_status, d.resolution::text as legacy_resolution, d.evidence_files, d.flagged_signals
       from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.h2h_match_id = $1`,
    [H.rule2],
  );
  ok('Rule 2 records a resolved auto case in Disputes -> Resolved with submissions, AI reading and confidence',
    caseB?.status === 'resolved' && caseB?.resolution === 'award_player_a' && caseB?.legacy_status === 'resolved'
    && caseB?.legacy_resolution === 'award_a' && num(caseB?.ai_confidence) === 0.95
    && Array.isArray(caseB?.metadata?.submissions) && caseB.metadata.submissions.length === 2
    && caseB.metadata.ai_reading?.player1?.primary === 14 && caseB.metadata.evidence_artifacts?.length === 3
    && caseB.metadata.auto_resolved === true && caseB.metadata.duplicate_check === undefined);
  ok('Rule 2 legacy resolved dispute carries the 3 evidence artifacts (PNG, MP4, Twitch clip)',
    Array.isArray(caseB?.evidence_files) && caseB.evidence_files.length === 3
    && caseB.evidence_files.some((a) => a.artifact_type === 'screenshot') && caseB.evidence_files.some((a) => a.artifact_type === 'clip' && Number(a.video_seconds) === 10)
    && caseB.evidence_files.some((a) => a.twitch_clip_id === 'ClipP3Backup'));
  const strikeB = await q(`select player_id, strike_type, status, dispute_case_id, reason from public.player_dispute_strikes where h2h_match_id = $1`, [H.rule2]);
  ok('Rule 2 logs a false_report strike against the lying player (P2)',
    strikeB.length === 1 && strikeB[0].player_id === P2 && strikeB[0].strike_type === 'false_report' && strikeB[0].status === 'active'
    && strikeB[0].dispute_case_id === caseB.id);
  const linkedB = await q(`select id, dispute_case_id from public.ai_evidence_artifacts where h2h_match_id = $1`, [H.rule2]);
  ok('Rule 2 links all evidence artifacts to the resolved case', linkedB.length === 3 && linkedB.every((a) => a.dispute_case_id === caseB.id));
  const matchB = await q1(`select status::text as status, winner_id from public.matches where id = $1`, [H.rule2]);
  ok('Rule 2 H2H settles the wager via existing payout and marks the match completed', matchB.status === 'completed' && matchB.winner_id === P1);
  const watchB = await watch(oB.scope_key);
  ok('watch row for Rule 2 is COMPLETED, unmasked and shows the winner', watchB.status === 'COMPLETED' && watchB.masked === false && watchB.winner_slot === 'player1' && watchB.resolution_rule === 'TWO_OF_THREE_AI');

  await expectError(() => score(P1, sidB, -1, 2), /INVALID_SCORE/i, 'negative blind score rejected');
  await expectError(() => score(SUPPORT, sidB, 2, 1), /NOT_PARTICIPANT/i, 'non-participant blind score rejected');
  await expectError(() => score(P1, sidB, 2, 1), /BLIND_WINDOW_CLOSED/i, 'blind score after settlement window closed rejected');
  await expectError(() => damage(P1, sidB, 1000), /INVALID_STATE|BLIND_WINDOW_CLOSED/i, 'damage submission when not in TIEBREAKER_DAMAGE rejected');
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.vision_open_settlement('{}'::jsonb)`)),
    /FORBIDDEN|permission denied/i, 'authenticated user cannot call vision_open_settlement',
  );

  // ---------- K4. Rule 4: low AI confidence -> staff queue + staff resolve ----------
  await newMatch(H.low, 'warzone');
  const oL = await openWarzone(H.low);
  const sidL = oL.settlement_id;
  const pngL = await addArtifact(H.low, 'screenshot', 'gamertag_scoreboard', {
    bucket: 'vision-evidence', path: `h2h/${H.low}/scoreboard.png`, url: `https://storage.test/vision-evidence/h2h/${H.low}/scoreboard.png`, mime: 'image/png',
  });
  const sigL = await svc(async () =>
    q1(
      `insert into public.anti_cheat_signals (h2h_match_id, player_id, player_slot, signal_type, severity, source, detail, evidence)
       values ($1, $2, 'player2', 'hud_mismatch', 'high', 'hud_ocr', 'Kill counter disagreed with the scoreboard OCR', '{"delta": 2}'::jsonb) returning id`,
      [H.low, P2],
    ).then((r) => r.id),
  );
  await finalize(sidL, 'player1', 20, 3000, 0.88, 0.88, { kills: 20, damage: 3000 });
  await finalize(sidL, 'player2', 18, 2500, 0.9, 0.9, { kills: 18, damage: 2500 });
  await score(P1, sidL, 20, 10);
  const sL2 = await score(P2, sidL, 18, 8);
  ok('Rule 4: players disagree with AI confidence < 0.92 -> DISPUTED (escrow frozen, case pushed to Active Queue)',
    sL2.status === 'DISPUTED' && Boolean(sL2.dispute_case_id) && sL2.escrow_locked === true && sL2.winner_slot === null);
  const caseL = await q1(
    `select c.id, c.status, c.case_type, c.priority, c.ai_confidence, c.claimed_score_a, c.claimed_score_b, c.reason, c.details, c.metadata,
            d.id as legacy_id, d.status::text as legacy_status, d.pot, d.vod_url, d.evidence_files, d.flagged_signals, d.player_a, d.player_b
       from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.id = $1`,
    [sL2.dispute_case_id],
  );
  ok('Rule 4 opens an Active Queue case with submissions, AI reading + confidence, artifacts and linked flags',
    caseL?.status === 'open' && caseL?.case_type === 'score_dispute' && caseL?.priority === 'high' && num(caseL?.ai_confidence) === 0.88
    && caseL?.legacy_status === 'open' && caseL?.metadata?.submissions?.length === 2 && caseL?.metadata?.ai_reading?.player1?.primary === 20
    && caseL?.metadata?.evidence_artifacts?.length === 1 && caseL?.metadata?.anti_cheat_signals?.length === 1
    && caseL?.metadata?.reason_code === 'ai_confidence_low' && num(caseL?.pot) === 50 && caseL?.player_a === P1 && caseL?.player_b === P2,
    JSON.stringify({ status: caseL?.status, case_type: caseL?.case_type, priority: caseL?.priority, ai: caseL?.ai_confidence, legacy: caseL?.legacy_status,
      subs: caseL?.metadata?.submissions?.length, ai_p1: caseL?.metadata?.ai_reading?.player1?.primary, art: caseL?.metadata?.evidence_artifacts?.length,
      sig: caseL?.metadata?.anti_cheat_signals?.length, code: caseL?.metadata?.reason_code, pot: caseL?.pot, a: caseL?.player_a, b: caseL?.player_b }));
  ok('Rule 4 legacy dispute carries scoreboard PNG, signals and empty VOD fallback',
    Array.isArray(caseL?.evidence_files) && caseL.evidence_files.length === 1 && caseL.evidence_files[0].id === pngL
    && Array.isArray(caseL?.flagged_signals) && caseL.flagged_signals.includes('hud_mismatch') && caseL?.vod_url?.includes('storage.test'));
  const linkedL = await q(`select
      (select dispute_case_id from public.ai_evidence_artifacts where id = $1) as art_case,
      (select dispute_case_id from public.anti_cheat_signals where id = $2) as sig_case`, [pngL, sigL]);
  ok('Rule 4 links existing evidence artifacts and anti-cheat signals to the case', linkedL[0].art_case === sL2.dispute_case_id && linkedL[0].sig_case === sL2.dispute_case_id);
  const matchL = await q1(`select status::text as status, dispute_status from public.matches where id = $1`, [H.low]);
  ok('Rule 4 puts the H2H match into disputed state with escrow/funds frozen', matchL.status === 'disputed' && matchL.dispute_status === 'open');
  const watchL = await watch(oL.scope_key);
  ok('watch row shows DISPUTED, masked, escrow locked', watchL.status === 'DISPUTED' && watchL.masked === true && watchL.escrow_locked === true && watchL.player_1.primary_stat === null);
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.staff_resolve_blind_settlement($1, 'player1', 'self serve')`, [sidL])),
    /FORBIDDEN/i, 'player cannot staff-resolve a disputed settlement',
  );
  const resolvedL = await asUser('authenticated', MANAGER, async () =>
    q1(`select public.staff_resolve_blind_settlement($1, 'player2', 'VOD review confirmed P2 score') as r`, [sidL]).then((r) => r.r),
  );
  const afterL = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, m.status::text as mstatus, m.winner_id,
            c.status as cstatus, c.resolution as cresolution, d.status::text as dstatus, d.resolution::text as dresolution
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id
       join public.dispute_cases c on c.id = s.dispute_case_id join public.disputes d on d.id = s.legacy_dispute_id where s.id = $1`,
    [sidL],
  );
  ok('staff resolve (disputes.resolve) completes settlement, releases escrow, pays H2H winner and closes both queue rows',
    resolvedL.status === 'COMPLETED' && afterL.status === 'COMPLETED' && afterL.winner_slot === 'player2' && afterL.resolution_rule === 'STAFF'
    && afterL.escrow_locked === false && afterL.mstatus === 'completed' && afterL.winner_id === P2
    && afterL.cstatus === 'resolved' && afterL.cresolution === 'award_player_b' && afterL.dstatus === 'resolved' && afterL.dresolution === 'award_b');
  ok('Rule 4 low-confidence escalation does NOT log a false-report strike', (await q1(`select count(*)::int as n from public.player_dispute_strikes where h2h_match_id = $1`, [H.low])).n === 0);
  ok('watch row after staff resolve shows COMPLETED with P2 as winner', (await watch(oL.scope_key)).status === 'COMPLETED' && (await watch(oL.scope_key)).winner_slot === 'player2');

  // ---------- K5. Player-triggered dispute + existing admin resolve_dispute sync ----------
  await newMatch(H.manual, 'warzone');
  const oM = await openWarzone(H.manual);
  const sidM = oM.settlement_id;
  await finalize(sidM, 'player1', 5, 500, 0.99, 0.99, { kills: 5, damage: 500 });
  await finalize(sidM, 'player2', 3, 400, 0.99, 0.99, { kills: 3, damage: 400 });
  await score(P1, sidM, 5, 3);
  const dM = await dispute(P2, sidM, 'The host ended the lobby early');
  ok('Rule 4: a player clicking Dispute freezes the match into DISPUTED immediately', dM.status === 'DISPUTED' && Boolean(dM.dispute_case_id) && dM.escrow_locked === true);
  const p2M = await my(P2, sidM);
  ok('manual dispute before both submit keeps P1 score and AI reading hidden from P2', p2M.status === 'DISPUTED' && p2M.opponent_submitted === true && p2M.opponent_primary_submission === null && p2M.ai_reading === null && p2M.can_dispute === false);
  const legacyM = await q1(`select id, status::text as status, evidence_files from public.disputes where match_id = $1 and status = 'open'`, [H.manual]);
  const watchM = await watch(oM.scope_key);
  ok('manual dispute creates an open legacy dispute + masked DISPUTED watch row', Boolean(legacyM) && watchM.status === 'DISPUTED' && watchM.masked === true && watchM.player_2.primary_stat === null);
  await db.query(`update public.disputes set status = 'resolved', resolution = 'award_b', resolution_note = 'VOD shows player 2 won', resolved_at = now() where id = $1`, [legacyM.id]);
  const settledM = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, m.status::text as mstatus, m.winner_id, c.status as cstatus, c.resolution as cresolution
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id join public.dispute_cases c on c.id = s.dispute_case_id where s.id = $1`,
    [sidM],
  );
  ok('existing admin disputes.resolve flow syncs the settlement + bracket/H2H payout via trigger',
    settledM.status === 'COMPLETED' && settledM.winner_slot === 'player2' && settledM.resolution_rule === 'STAFF'
    && settledM.mstatus === 'completed' && settledM.winner_id === P2 && settledM.cstatus === 'resolved' && settledM.cresolution === 'award_player_b');

  // ---------- K6. stream.offline disconnect always escalates (Rule 4) ----------
  await newMatch(H.disconnect, 'warzone');
  const oD = await openWarzone(H.disconnect);
  const sidD = oD.settlement_id;
  await finalize(sidD, 'player1', 10, 1700, 0.99, 0.99, { kills: 10, damage: 1700 });
  await finalize(sidD, 'player2', 8, 1500, 0.99, 0.99, { kills: 8, damage: 1500 });
  const sigD = await svc(async () =>
    q1(`insert into public.anti_cheat_signals (h2h_match_id, player_slot, signal_type, severity, source, detail)
        values ($1, 'player2', 'stream_interrupted', 'high', 'ai_referee', 'Twitch stream.offline event during live match') returning id`, [H.disconnect]).then((r) => r.id),
  );
  const sD2 = await q1(`select status, dispute_case_id, legacy_dispute_id, escrow_locked from public.match_settlements where id = $1`, [sidD]);
  const caseD = await q1(`select c.case_type, c.status, c.metadata, d.flagged_signals, d.id as legacy_id from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.id = $1`, [sD2.dispute_case_id]);
  ok('stream.offline disconnect escalates immediately (before players submit) with escrow locked',
    sD2.status === 'DISPUTED' && Boolean(sD2.dispute_case_id) && Boolean(sD2.legacy_dispute_id) && sD2.escrow_locked === true);
  ok('disconnect escalation uses case_type disconnect, records stream_disconnect, AI reading and links the signal',
    caseD?.case_type === 'disconnect' && caseD?.status === 'open' && caseD?.metadata?.stream_disconnect === true && caseD?.metadata?.reason_code === 'stream_disconnect'
    && Boolean(caseD?.metadata?.ai_reading) && caseD?.metadata?.anti_cheat_signals?.length === 1 && caseD?.flagged_signals?.includes('stream_interrupted')
    && (await q1(`select dispute_case_id from public.anti_cheat_signals where id = $1`, [sigD])).dispute_case_id === sD2.dispute_case_id);
  ok('disconnect escalation leaves the H2H match disputed and watch row masked DISPUTED', (await q1(`select status::text as status from public.matches where id = $1`, [H.disconnect])).status === 'disputed' && (await watch(oD.scope_key)).status === 'DISPUTED');

  // ---------- K7. Rule 3: 10-minute timeout auto-settlement ----------
  await newMatch(H.timeoutOne, 'warzone');
  const oT1 = await openWarzone(H.timeoutOne);
  const sidT1 = oT1.settlement_id;
  await finalize(sidT1, 'player1', 9, 1500, 0.95, 0.95, { kills: 9, damage: 1500 });
  await finalize(sidT1, 'player2', 7, 1200, 0.95, 0.95, { kills: 7, damage: 1200 });
  await score(P1, sidT1, 9, 7);
  await expireNow(sidT1);
  const swT1 = await svc(async () => q1(`select public.expire_blind_settlements() as r`).then((r) => r.r));
  const t1 = await q1(
    `select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, m.status::text as mstatus, m.winner_id,
            (select count(*)::int from public.player_dispute_strikes where h2h_match_id = $1) as strikes,
            (select count(*)::int from public.dispute_cases where h2h_match_id = $1) as cases
       from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $2`,
    [H.timeoutOne, sidT1],
  );
  ok('expire_blind_settlements sweeps due settlements', swT1.processed >= 1 && swT1.completed >= 1);
  ok('Rule 3: timeout with only one submitter matching AI (>= 0.92) auto-settles in their favour',
    t1.status === 'COMPLETED' && t1.winner_slot === 'player1' && t1.resolution_rule === 'TIMEOUT_ONE_SUBMITTER'
    && t1.escrow_locked === false && t1.mstatus === 'completed' && t1.winner_id === P1 && t1.strikes === 0 && t1.cases === 0);
  ok('watch row after timeout auto-settle is COMPLETED and unmasked', (await watch(oT1.scope_key)).status === 'COMPLETED' && (await watch(oT1.scope_key)).masked === false);

  await newMatch(H.timeoutAi, 'warzone');
  const oT2 = await openWarzone(H.timeoutAi);
  const sidT2 = oT2.settlement_id;
  await finalize(sidT2, 'player1', 6, 900, 0.96, 0.96, { kills: 6, damage: 900 });
  await finalize(sidT2, 'player2', 8, 1100, 0.97, 0.97, { kills: 8, damage: 1100 });
  await expireNow(sidT2);
  const t2my = await my(P2, sidT2);
  const t2 = await q1(`select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, s.blind_deadline, m.status::text as mstatus, m.winner_id from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $1`, [sidT2]);
  const t2GraceSecs = num((await q1(`select extract(epoch from (blind_deadline - now()))::numeric as ttl from public.match_settlements where id = $1`, [sidT2])).ttl);
  const wT2 = await watch(oT2.scope_key);
  const t2Alert = await q1(`select title, deadline from public.player_match_alerts where settlement_id = $1 and milestone = 'AI_AUTO_SUBMITTED' limit 1`, [sidT2]);
  ok('Timer #3: timeout with no submissions and AI confidence >= 0.92 enters AI_AUTO_SETTLED_GRACE for 10 minutes (lazy on read, escrow held, no payout)',
    t2my.status === 'AI_AUTO_SETTLED_GRACE' && t2my.winner_slot === null && t2my.escrow_locked === true
    && t2my.ai_auto_submitted === true && t2my.can_dispute_ai_score === true && t2my.can_dispute === true
    && num(t2my.ai_reading?.confidence) === 0.96 && num(t2my.ai_reading?.player_1?.primary) === 6 && num(t2my.ai_reading?.player_2?.primary) === 8
    && t2.status === 'AI_AUTO_SETTLED_GRACE' && t2.winner_slot === null && t2.escrow_locked === true
    && t2.mstatus !== 'completed' && t2.winner_id === null && t2GraceSecs > 590 && t2GraceSecs <= 600);
  ok('Timer #3: /watch shows the AI-submitted score unmasked during the dispute window and players get the dispute alert',
    wT2.status === 'AI_AUTO_SETTLED_GRACE' && wT2.masked === false && num(wT2.player_1.primary_stat) === 6 && num(wT2.player_2.primary_stat) === 8
    && wT2.winner_slot === null && wT2.escrow_locked === true && wT2.blind_deadline !== null
    && t2Alert?.title === 'AI Auto-Submitted Score — Dispute Window Open');
  await expireNow(sidT2);
  const swT2 = await svc(async () => q1(`select public.expire_blind_settlements() as r`).then((r) => r.r));
  const t2Done = await q1(`select s.status, s.winner_slot, s.resolution_rule, s.escrow_locked, m.status::text as mstatus, m.winner_id from public.match_settlements s join public.matches m on m.id = s.h2h_match_id where s.id = $1`, [sidT2]);
  ok('Timer #3: no dispute before 00:00 auto-finalizes the AI score and releases the payout',
    t2Done.status === 'COMPLETED' && t2Done.winner_slot === 'player2' && t2Done.resolution_rule === 'TIMEOUT_AI_ONLY'
    && t2Done.escrow_locked === false && t2Done.mstatus === 'completed' && t2Done.winner_id === P2 && swT2.completed >= 1);
  ok('Timer #3: /watch shows COMPLETED and unmasked after auto-finalize',
    (await watch(oT2.scope_key)).status === 'COMPLETED' && (await watch(oT2.scope_key)).masked === false
    && (await watch(oT2.scope_key)).winner_slot === 'player2');

  await newMatch(H.timeoutLow, 'warzone');
  const oT3 = await openWarzone(H.timeoutLow);
  const sidT3 = oT3.settlement_id;
  await finalize(sidT3, 'player1', 5, 500, 0.91, 0.91, { kills: 5, damage: 500 });
  await finalize(sidT3, 'player2', 6, 600, 0.91, 0.91, { kills: 6, damage: 600 });
  await expireNow(sidT3);
  await svc(() => db.query(`select public.expire_blind_settlements()`));
  const t3 = await q1(`select status, winner_slot from public.match_settlements where id = $1`, [sidT3]);
  const caseT3 = await q1(`select c.status, c.metadata, d.status::text as dstatus from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.h2h_match_id = $1`, [H.timeoutLow]);
  ok('Rule 3: timeout with no submissions and AI confidence < 0.92 escalates to staff',
    t3.status === 'DISPUTED' && t3.winner_slot === null && caseT3?.status === 'open' && caseT3?.dstatus === 'open' && caseT3?.metadata?.reason_code === 'timeout_no_submissions');
  ok('watch row for low-confidence timeout escalation is DISPUTED and masked', (await watch(oT3.scope_key)).status === 'DISPUTED' && (await watch(oT3.scope_key)).masked === true);

  await newMatch(H.timeoutMismatch, 'warzone');
  const oT4 = await openWarzone(H.timeoutMismatch);
  const sidT4 = oT4.settlement_id;
  await finalize(sidT4, 'player1', 5, 500, 0.99, 0.99, { kills: 5, damage: 500 });
  await finalize(sidT4, 'player2', 4, 400, 0.99, 0.99, { kills: 4, damage: 400 });
  await score(P1, sidT4, 6, 4);
  await expireNow(sidT4);
  await svc(() => db.query(`select public.expire_blind_settlements()`));
  const caseT4 = await q1(`select c.status, c.metadata from public.dispute_cases c where c.h2h_match_id = $1`, [H.timeoutMismatch]);
  ok('Rule 3: timeout with one submitter that does NOT match AI escalates to staff',
    caseT4?.status === 'open' && caseT4?.metadata?.reason_code === 'timeout_one_submitter_unverified'
    && (await q1(`select status from public.match_settlements where id = $1`, [sidT4])).status === 'DISPUTED');

  // ---------- K8. Sports OVERTIME_REPLAY loop + Bracket Tournament advancement ----------
  const bracketT3 = [
    { id: 'semi1', round: 1, label: 'Semifinal 1', playerA: U1, playerB: U2, status: 'ready', feederA: null, feederB: null },
    { id: 'semi2', round: 1, label: 'Semifinal 2', playerA: U2, playerB: U1, status: 'ready', feederA: null, feederB: null },
    { id: 'final', round: 2, label: 'Final', playerA: 'TBD', playerB: 'TBD', status: 'waiting',
      feederA: { matchId: 'semi1', take: 'winner' }, feederB: { matchId: 'semi2', take: 'winner' } },
  ];
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket)
     values ($1, 'AI Ref Part 3 Bracket', 'madden27', 10, 4, 4, now(), $2::jsonb)`,
    [T3, JSON.stringify(bracketT3)],
  );
  const openSports = (tid, tmid, extra = {}) => open({
    match_type: 'TOURNAMENT', tournament_id: tid, tournament_match_id: tmid, game_id: 'madden27', primary_metric: 'points',
    primary_label: 'POINTS', secondary_label: 'YARDS', tie_breaker_kind: 'sports', player_slot: 'player1', ...extra,
  });
  const oS = await openSports(T3, 'semi1');
  const sidS = oS.settlement_id;
  ok('vision_open_settlement opens a TOURNAMENT scope and resolves bracket players by gamertag',
    oS.status === 'PRE_MATCH' && oS.scope_key === `tour:${T3}:semi1` && oS.match_type === 'TOURNAMENT'
    && oS.player_1_id === P1 && oS.player_2_id === P2 && oS.tie_breaker_kind === 'sports');
  let wS = await watch(oS.scope_key);
  ok('tournament watch row exposes match_id, match_type TOURNAMENT, game metadata and resolved gamertags',
    wS?.match_id === 'semi1' && wS?.match_type === 'TOURNAMENT' && wS?.tournament_id === T3 && wS?.game_title === 'Madden NFL 27'
    && wS?.player_1?.gamertag === U1 && wS?.player_2?.gamertag === U2 && wS?.primary_label === 'POINTS' && wS?.tie_breaker_kind === 'sports');
  await syncLive(sidS, 'player1', 14, { yards: 210, turnovers: 1 }, 0.96, 0.8);
  wS = await watch(oS.scope_key);
  ok('tournament live sync updates /watch with secondary stats and latency', wS.status === 'LIVE' && wS.player_1.is_live === true && num(wS.player_1.primary_stat) === 14 && wS.player_1.secondary_stats.yards === 210 && wS.player_1.secondary_stats.turnovers === 1 && num(wS.sync_latency_sec) === 0.8);
  await finalize(sidS, 'player1', 21, null, 0.97, null, { points: 21, yards: 320 });
  await finalize(sidS, 'player2', 21, null, 0.97, null, { points: 21, yards: 305 });
  wS = await watch(oS.scope_key);
  ok('tournament BLIND_SUBMISSION masks numbers on /watch', wS.status === 'BLIND_SUBMISSION' && wS.masked === true && wS.player_1.primary_stat === null && wS.player_2.primary_stat === null);
  await score(P1, sidS, 21, 21);
  const sS2 = await score(P2, sidS, 21, 21);
  ok('sports tie with no dispute (Player A == Player B == AI) transitions to OVERTIME_REPLAY (not COMPLETED)',
    sS2.status === 'OVERTIME_REPLAY' && sS2.round_no === 1 && sS2.overtime_round === 1 && sS2.blind_deadline === null
    && sS2.escrow_locked === true && sS2.winner_slot === null && sS2.can_dispute === true && sS2.can_submit_primary === false
    && sS2.ai_reading === null && sS2.previous_round?.player_1_primary === 21 && sS2.previous_round?.player_2_primary === 21);
  const roundS = await q1(`select player_1_finalized, player_2_finalized, ai_1_primary, ai_2_primary, round_no, overtime_round, escrow_locked, armed_at from public.match_settlements where id = $1`, [sidS]);
  const t3b = await q1(`select bracket, status::text as status, champion from public.tournaments where id = $1`, [T3]);
  const semi1Now = t3b.bracket.find((m) => m.id === 'semi1');
  const finalNow = t3b.bracket.find((m) => m.id === 'final');
  ok('OVERTIME_REPLAY keeps escrow locked, clears AI readings/finalized flags, increments round, bracket not advanced',
    roundS.player_1_finalized === false && roundS.player_2_finalized === false && roundS.ai_1_primary === null && roundS.ai_2_primary === null
    && roundS.round_no === 1 && roundS.overtime_round === 1 && roundS.escrow_locked === true && roundS.armed_at === null
    && semi1Now?.status === 'ready' && semi1Now?.winner == null && finalNow?.status === 'waiting' && finalNow?.playerA === 'TBD' && t3b.status !== 'completed');
  wS = await watch(oS.scope_key);
  ok('watch row shows OVERTIME_REPLAY with cleared scores, locked escrow and round 1',
    wS.status === 'OVERTIME_REPLAY' && wS.masked === false && wS.winner_slot === null && wS.round_no === 1 && wS.overtime_round === 1
    && wS.escrow_locked === true && wS.blind_deadline === null && wS.player_1.primary_stat === null && wS.player_2.primary_stat === null);
  const armedS = await svc(async () => q1(`select public.vision_mark_replay_armed($1, 'Replay game 2 armed') as r`, [sidS]).then((r) => r.r));
  const armedRow = await q1(`select armed_at, replay_note from public.match_settlements where id = $1`, [sidS]);
  const myS1 = await my(P1, sidS);
  ok('vision_mark_replay_armed re-arms the watcher and players are told to start their replay',
    armedS.status === 'OVERTIME_REPLAY' && armedRow.armed_at !== null && armedRow.replay_note === 'Replay game 2 armed' && myS1.replay_armed === true && myS1.can_dispute === true && myS1.can_submit_primary === false);

  const fS1 = await finalize(sidS, 'player1', 28, null, 0.98, null, { points: 28, yards: 410 });
  const fS2 = await finalize(sidS, 'player2', 24, null, 0.98, null, { points: 24, yards: 350 });
  const ttlS = await q1(`select extract(epoch from (blind_deadline - now()))::numeric as ttl, round_no, status from public.match_settlements where id = $1`, [sidS]);
  wS = await watch(oS.scope_key);
  ok('replay finalize reopens the 10-minute BLIND_SUBMISSION window on the next round and re-masks /watch',
    fS1.status === 'BLIND_SUBMISSION' && fS2.status === 'BLIND_SUBMISSION' && ttlS.round_no === 1 && ttlS.ttl > 590 && ttlS.ttl <= 600
    && wS.status === 'BLIND_SUBMISSION' && wS.masked === true && wS.blind_deadline !== null && wS.player_1.primary_stat === null);
  await score(P1, sidS, 28, 24);
  const sS3 = await score(P2, sidS, 24, 28);
  const semi1 = (await q1(`select bracket from public.tournaments where id = $1`, [T3])).bracket;
  const semi1Done = semi1.find((m) => m.id === 'semi1');
  const finalAfterSemi1 = semi1.find((m) => m.id === 'final');
  ok('replay blind submission (3-way) settles the tournament match and advances the winner in the bracket',
    sS3.status === 'COMPLETED' && sS3.winner_slot === 'player1' && sS3.resolution_rule === 'THREE_WAY_MATCH' && sS3.escrow_locked === false
    && semi1Done?.status === 'completed' && semi1Done?.winner === U1 && Number(semi1Done?.playerAScore) === 28 && Number(semi1Done?.playerBScore) === 24
    && typeof semi1Done?.completedAt === 'number' && finalAfterSemi1?.playerA === U1 && finalAfterSemi1?.playerB === 'TBD' && finalAfterSemi1?.status === 'waiting');
  ok('tournament settlement does not touch any H2H match or wallet payout', (await q1(`select count(*)::int as n from public.matches where id = $1`, [H.sports])).n === 0);

  // semi2: Rule 2 -> bracket final becomes ready with both winners
  const oS2 = await openSports(T3, 'semi2');
  const sidS2 = oS2.settlement_id;
  ok('semi2 player slots resolve from bracket names (playerA = P2 profile, playerB = P1 profile)', oS2.player_1_id === P2 && oS2.player_2_id === P1);
  await finalize(sidS2, 'player1', 10, null, 0.96, null, { points: 10 });
  await finalize(sidS2, 'player2', 9, null, 0.96, null, { points: 9 });
  await score(P2, sidS2, 10, 9);
  const sS2b = await score(P1, sidS2, 8, 10);
  const br2 = (await q1(`select bracket from public.tournaments where id = $1`, [T3])).bracket;
  const semi2Done = br2.find((m) => m.id === 'semi2');
  const finalReady = br2.find((m) => m.id === 'final');
  const strikeS2 = await q(`select player_id, strike_type, tournament_id, tournament_match_id, dispute_case_id from public.player_dispute_strikes where tournament_id = $1`, [T3]);
  ok('Rule 2 on a bracket match advances the 2-of-3 winner and logs a false_report strike on the liar',
    sS2b.status === 'COMPLETED' && sS2b.winner_slot === 'player1' && sS2b.resolution_rule === 'TWO_OF_THREE_AI'
    && semi2Done?.status === 'completed' && semi2Done?.winner === U2 && strikeS2.length === 1 && strikeS2[0].player_id === P1
    && strikeS2[0].strike_type === 'false_report' && strikeS2[0].tournament_match_id === 'semi2' && Boolean(strikeS2[0].dispute_case_id));
  ok('bracket final becomes ready with both semifinal winners when the second feeder completes',
    finalReady?.status === 'ready' && finalReady?.playerA === U1 && finalReady?.playerB === U2 && typeof finalReady?.startedAt === 'number');
  const caseS2 = await q1(`select status, resolution, legacy_dispute_id from public.dispute_cases where tournament_id = $1 and tournament_match_id = 'semi2'`, [T3]);
  ok('Rule 2 auto-resolved bracket case is recorded in Resolved + legacy disputes', caseS2?.status === 'resolved' && caseS2?.resolution === 'award_player_a' && Boolean(caseS2?.legacy_dispute_id));

  // final: terminal match completes the tournament
  const oS3 = await openSports(T3, 'final');
  const sidS3 = oS3.settlement_id;
  ok('final resolves both bracket finalists (P1 = playerA, P2 = playerB)', oS3.player_1_id === P1 && oS3.player_2_id === P2,
    JSON.stringify({ oS3, finalReady, U1, U2 }));
  await finalize(sidS3, 'player1', 3, null, 0.95, null, { points: 3 });
  await finalize(sidS3, 'player2', 1, null, 0.95, null, { points: 1 });
  await score(P1, sidS3, 3, 1);
  const sS3b = await score(P2, sidS3, 1, 3);
  const t3Done = await q1(`select status::text as status, champion, runner_up, finalized_at, bracket_locked_at, bracket from public.tournaments where id = $1`, [T3]);
  const finalDone = t3Done.bracket.find((m) => m.id === 'final');
  ok('terminal bracket match marks the tournament completed with champion + runner-up',
    sS3b.status === 'COMPLETED' && finalDone?.status === 'completed' && finalDone?.winner === U1 && Number(finalDone?.playerAScore) === 3 && Number(finalDone?.playerBScore) === 1
    && t3Done.status === 'completed' && t3Done.champion === U1 && t3Done.runner_up === U2 && t3Done.finalized_at !== null && t3Done.bracket_locked_at !== null);
  const wF = await watch(oS3.scope_key);
  ok('watch row for the bracket final is COMPLETED with winner and unmasked score', wF.status === 'COMPLETED' && wF.match_type === 'TOURNAMENT' && wF.match_id === 'final' && wF.masked === false && wF.winner_slot === 'player1' && num(wF.player_1.primary_stat) === 3 && num(wF.player_2.primary_stat) === 1);

  // ---------- K9. Bracket pause on escalation + legacy resolve trigger sync ----------
  const bracketT4 = [{ id: 'r1', round: 1, label: 'Final', playerA: U1, playerB: U2, status: 'ready', feederA: null, feederB: null }];
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket)
     values ($1, 'AI Ref Part 3 Pause', 'warzone', 10, 2, 2, now(), $2::jsonb)`,
    [T4, JSON.stringify(bracketT4)],
  );
  const oP = await open({
    match_type: 'TOURNAMENT', tournament_id: T4, tournament_match_id: 'r1', game_id: 'warzone', primary_metric: 'kills',
    primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  ok('pause fixture uses the battle damage tie-breaker', oP.tie_breaker_kind === 'battle_damage');
  const sidP = oP.settlement_id;
  await finalize(sidP, 'player1', 7, 1400, 0.99, 0.99, { kills: 7, damage: 1400 });
  await finalize(sidP, 'player2', 7, 1500, 0.99, 0.99, { kills: 7, damage: 1500 });
  await score(P1, sidP, 7, 7);
  const tieP = await score(P2, sidP, 7, 7);
  ok('tied bracket kills + tied blind submissions route to TIEBREAKER_DAMAGE before any disconnect',
    tieP.status === 'TIEBREAKER_DAMAGE' && tieP.blind_deadline !== null && tieP.winner_slot === null && tieP.escrow_locked === true);
  await svc(async () =>
    q1(`insert into public.anti_cheat_signals (tournament_id, tournament_match_id, player_slot, signal_type, severity, source, detail)
        values ($1, 'r1', 'player1', 'stream_interrupted', 'high', 'ai_referee', 'Twitch stream.offline during bracket match')`, [T4]),
  );
  const sP2 = await q1(`select status, dispute_case_id, legacy_dispute_id, escrow_locked from public.match_settlements where id = $1`, [sidP]);
  const caseP = await q1(
    `select c.status, c.case_type, c.tournament_id, c.tournament_match_id, c.legacy_dispute_id, c.metadata,
            d.status::text as dstatus, d.tournament_id as d_tid, d.bracket_match_id as d_bmid
       from public.dispute_cases c join public.disputes d on d.id = c.legacy_dispute_id where c.id = $1`,
    [sP2.dispute_case_id],
  );
  ok('disconnect on a bracket match escalates immediately to the staff queue with tournament scope',
    sP2.status === 'DISPUTED' && sP2.escrow_locked === true && Boolean(sP2.dispute_case_id) && caseP?.status === 'open' && caseP?.case_type === 'disconnect'
    && caseP?.tournament_id === T4 && caseP?.tournament_match_id === 'r1' && caseP?.dstatus === 'open' && caseP?.d_tid === T4 && caseP?.d_bmid === 'r1'
    && caseP?.metadata?.stream_disconnect === true);
  const t4Paused = await q1(`select status::text as status, bracket, champion from public.tournaments where id = $1`, [T4]);
  const r1Paused = t4Paused.bracket.find((m) => m.id === 'r1');
  const wP = await watch(oP.scope_key);
  ok('escalation pauses bracket advancement and freezes the tournament slot (disputed match, escrow locked, watch masked)',
    r1Paused?.status === 'disputed' && Boolean(r1Paused?.disputeReason) && r1Paused?.winner == null && t4Paused.status !== 'completed'
    && t4Paused.champion == null && wP.status === 'DISPUTED' && wP.masked === true && wP.escrow_locked === true && wP.match_type === 'TOURNAMENT');
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.expire_blind_settlements()`)),
    /FORBIDDEN|permission denied/i, 'authenticated user cannot run expire_blind_settlements',
  );
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.vision_open_settlement('{}'::jsonb)`)),
    /FORBIDDEN|permission denied/i, 'authenticated user cannot open a settlement',
  );

  // Resolve through the existing admin disputes flow (legacy row -> trigger -> settlement + bracket).
  await db.query(
    `update public.disputes set status = 'resolved', resolution = 'award_b', resolution_note = 'VOD review awarded player 2', resolved_at = now() where id = $1`,
    [caseP.legacy_dispute_id],
  );
  const t4Done = await q1(`select status::text as status, bracket, champion, runner_up, finalized_at from public.tournaments where id = $1`, [T4]);
  const r1Done = t4Done.bracket.find((m) => m.id === 'r1');
  const casePDone = await q1(`select status, resolution, resolution_note from public.dispute_cases where id = $1`, [sP2.dispute_case_id]);
  const wPDone = await watch(oP.scope_key);
  ok('legacy admin resolve on a paused bracket match completes the settlement, advances the winner and finishes the tournament',
    r1Done?.status === 'completed' && r1Done?.winner === U2 && Number(r1Done?.playerAScore) === 7 && Number(r1Done?.playerBScore) === 7
    && t4Done.status === 'completed' && t4Done.champion === U2 && t4Done.runner_up === U1 && t4Done.finalized_at !== null
    && casePDone?.status === 'resolved' && casePDone?.resolution === 'award_player_b'
    && wPDone.status === 'COMPLETED' && wPDone.winner_slot === 'player2' && wPDone.masked === false);

  // ---------- K10. Internal helpers and service RPCs are locked down ----------
  const helperSigs = [
    'public._complete_blind_settlement(uuid, text, text, text, numeric, numeric)',
    'public._escalate_blind_settlement(uuid, text, text, uuid)',
    'public._resolve_primary_result(uuid, numeric, numeric, text, text, text, timestamptz)',
    'public._evaluate_blind_primary(uuid, boolean, timestamptz)',
    'public._evaluate_blind_damage(uuid, boolean, timestamptz)',
    'public._log_auto_resolved(uuid, text, text, text, text)',
    'public._advance_tournament_bracket(text, text, text, numeric, numeric)',
    'public._mark_tournament_bracket_disputed(text, text, text)',
    'public._settlement_evidence_packet(public.match_settlements)',
    'public._settlement_event(uuid, text, text, jsonb)',
    'public._sync_watch_state_from_settlement()',
    'public._trg_disputes_sync_blind_settlement()',
    'public._trg_disconnect_escalate_settlement()',
  ];
  const helperGrants = [];
  for (const sig of helperSigs) {
    helperGrants.push(await q1(
      `select has_function_privilege('anon', $1, 'execute') as anon_exec,
              has_function_privilege('authenticated', $1, 'execute') as auth_exec,
              has_function_privilege('service_role', $1, 'execute') as svc_exec`,
      [sig],
    ));
  }
  ok('anon and authenticated cannot execute any internal Part 3 SECURITY DEFINER helper',
    helperGrants.every((row) => row.anon_exec === false && row.auth_exec === false));
  ok('service_role keeps EXECUTE on the internal helpers (worker + triggers keep working)',
    helperGrants.every((row) => row.svc_exec === true));
  const rpcGrants = await q1(
    `select
       has_function_privilege('anon', 'public.get_my_blind_settlement(uuid, uuid, text, text)', 'execute') as anon_read,
       has_function_privilege('anon', 'public.submit_blind_score(uuid, integer, integer)', 'execute') as anon_score,
       has_function_privilege('anon', 'public.submit_blind_damage(uuid, integer)', 'execute') as anon_damage,
       has_function_privilege('anon', 'public.dispute_blind_settlement(uuid, text)', 'execute') as anon_dispute,
       has_function_privilege('anon', 'public.staff_resolve_blind_settlement(uuid, text, text)', 'execute') as anon_staff,
       has_function_privilege('anon', 'public.expire_blind_settlements()', 'execute') as anon_expire,
       has_function_privilege('anon', 'public.vision_open_settlement(jsonb)', 'execute') as anon_open,
       has_function_privilege('authenticated', 'public.vision_finalize_player(uuid, text, numeric, numeric, numeric, numeric, jsonb)', 'execute') as auth_finalize,
       has_function_privilege('authenticated', 'public.expire_blind_settlements()', 'execute') as auth_expire`,
  );
  ok('anon has no EXECUTE grant on any Part 3 RPC and authenticated has no service RPC grant',
    rpcGrants.anon_read === false && rpcGrants.anon_score === false && rpcGrants.anon_damage === false
    && rpcGrants.anon_dispute === false && rpcGrants.anon_staff === false && rpcGrants.anon_expire === false
    && rpcGrants.anon_open === false && rpcGrants.auth_finalize === false && rpcGrants.auth_expire === false);
  const anonCall = await asUser('anon', null, () =>
    q1(`select public._complete_blind_settlement($1, 'player1', 'STAFF', 'hijack', null, null)`, [sidP]).then(() => 'allowed').catch((err) => String(err.message ?? err)),
  );
  ok('anon calling _complete_blind_settlement directly is rejected with a permission error', /permission denied/i.test(anonCall));
}
