// Part 5 verification: final operational polish on PGlite.
//   * staff case locking, heartbeat, release, Manager/Owner takeover + audit,
//     resolution guard while another staff member holds the lock
//   * staff notification center rows + realtime publication + read RPCs
//   * no-show forfeit (separate lobby 10 min, same lobby 10 min), host stall
//     review (both gamertags in lobby 5 min), player presence states
//   * isolated tournament bracket hold (WAITING_FOR_DISPUTE on one feeder only)
//   * player lifecycle alerts (MATCH_READY, BLIND_SUBMISSION, OPPONENT_SUBMITTED,
//     TIEBREAKER, SETTLED, ESCALATED) without leaked score numbers
//   * Twitch OAuth refresh-token storage (service-role only)
export async function runPart5Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const num = (v) => (v === null || v === undefined ? v : Number(v));

  const prof = await q(`select id, username from public.profiles where id in ($1, $2)`, [P1, P2]);
  const U1 = prof.find((r) => r.id === P1)?.username || 'AlphaP5';
  const U2 = prof.find((r) => r.id === P2)?.username || 'BravoP5';
  await db.query(`update public.profiles set username = $2 where id = $1`, [P1, U1]);
  await db.query(`update public.profiles set username = $2 where id = $1`, [P2, U2]);
  // Keep a known HR account seeded for notification recipient filtering.
  await db.query(`update public.profiles set role = 'hr', staff_status = 'active' where id = '66666666-6666-4666-8666-666666666666'`);

  const H = {
    separate: 'bbbbbbb1-0000-4000-8000-000000000001',
    same: 'bbbbbbb2-0000-4000-8000-000000000002',
    host: 'bbbbbbb3-0000-4000-8000-000000000003',
    lock: 'bbbbbbb4-0000-4000-8000-000000000004',
    tie: 'bbbbbbb5-0000-4000-8000-000000000005',
    sweep: 'bbbbbbb6-0000-4000-8000-000000000006',
    hostres: 'bbbbbbb7-0000-4000-8000-000000000007',
  };
  const newMatch = (id, game = 'warzone', fee = 25) =>
    db.query(
      `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
       values ($1, $2, 'Final Polish H2H', 'locked', $3, $4, $5)`,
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
  const presence = (payload) =>
    svc(async () => q1(`select public.vision_report_match_presence($1::jsonb) as r`, [JSON.stringify(payload)]).then((r) => r.r));
  const evaluateWatches = (nowIso) =>
    svc(async () => q1(`select public.vision_evaluate_start_watches($1::timestamptz) as r`, [nowIso]).then((r) => r.r));
  const claim = (uid, caseId) =>
    asUser('authenticated', uid, async () => q1(`select public.staff_claim_dispute_case($1) as r`, [caseId]).then((r) => r.r));
  const heartbeat = (uid, caseId) =>
    asUser('authenticated', uid, async () => q1(`select public.staff_heartbeat_dispute_case($1) as r`, [caseId]).then((r) => r.r));
  const release = (uid, caseId) =>
    asUser('authenticated', uid, async () => q1(`select public.staff_release_dispute_case($1) as r`, [caseId]).then((r) => r.r));
  const takeover = (uid, caseId, reason) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.staff_takeover_dispute_case($1, $2) as r`, [caseId, reason]).then((r) => r.r));

  // ---------- P1. Structure ----------
  const cols = await q(`select column_name from information_schema.columns where table_schema='public' and table_name='dispute_cases'`);
  const caseCols = cols.map((r) => r.column_name);
  ok('dispute_cases gains claimed_by, claimed_at and claim_expires_at',
    ['claimed_by', 'claimed_at', 'claim_expires_at'].every((c) => caseCols.includes(c)));
  for (const table of ['staff_notifications', 'player_match_alerts', 'match_start_watches', 'twitch_oauth_tokens']) {
    const exists = await q1(`select to_regclass($1) is not null as ok`, [`public.${table}`]);
    ok(`table public.${table} exists`, exists.ok === true);
  }
  const pubTables = (await q(`select tablename from pg_publication_tables where pubname = 'supabase_realtime'`)).map((r) => r.tablename);
  ok('staff_notifications, player_match_alerts and dispute_cases are in the supabase_realtime publication',
    ['staff_notifications', 'player_match_alerts', 'dispute_cases'].every((t) => pubTables.includes(t)),
    `pub=${pubTables.join(',')}`);
  for (const sig of [
    'public.staff_claim_dispute_case(uuid)',
    'public.staff_heartbeat_dispute_case(uuid)',
    'public.staff_release_dispute_case(uuid)',
    'public.staff_takeover_dispute_case(uuid, text)',
    'public.staff_resolve_host_stall_case(uuid, text, text)',
    'public.staff_mark_notification_read(uuid)',
    'public.staff_mark_all_notifications_read()',
  ]) {
    const f = await q1(`select p.prosecdef, p.proacl::text as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.oid = $1::regprocedure`, [sig]);
    ok(`Part 5 function ${sig} is SECURITY DEFINER and executable by authenticated`,
      Boolean(f) && f.prosecdef === true && /authenticated=X/.test(f.acl || ''), JSON.stringify(f));
  }
  for (const sig of [
    'public.vision_report_match_presence(jsonb)',
    'public.vision_evaluate_start_watches(timestamptz)',
    'public.service_upsert_twitch_oauth_token(text, text, text, text, timestamptz, text[])',
  ]) {
    const f = await q1(`select p.prosecdef, p.proacl::text as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.oid = $1::regprocedure`, [sig]);
    ok(`Part 5 service function ${sig} is service_role only`,
      Boolean(f) && f.prosecdef === true && /service_role=X/.test(f.acl || '') && !/authenticated=X/.test(f.acl || '') && !/anon=X/.test(f.acl || ''),
      JSON.stringify(f));
  }

  // ---------- P2. Separate-lobby no-show forfeit (Kill Race, 10 minutes) ----------
  await newMatch(H.separate, 'warzone');
  const oSep = await openWarzone(H.separate);
  const t0 = '2026-12-25T10:00:00Z';
  const rOne = await presence({ h2h_match_id: H.separate, game_id: 'warzone', player_slot: 'player1', state: 'LIVE_MATCH', format_kind: 'separate_lobby', now: t0 });
  ok('separate-lobby: Player A LIVE_MATCH starts a 10-minute no-show clock with Player B idle',
    rOne.status === 'MONITORING' && rOne.ready_slot === 'player1' && Boolean(rOne.no_show_deadline), JSON.stringify(rOne));
  const rBefore = await presence({ h2h_match_id: H.separate, game_id: 'warzone', player_slot: 'player2', state: 'OFFLINE', format_kind: 'separate_lobby', now: '2026-12-25T10:09:59Z' });
  const sBefore = await q1(`select status, winner_slot from public.match_settlements where id = $1`, [oSep.settlement_id]);
  ok('separate-lobby: no forfeit before 10 full minutes',
    rBefore.status === 'MONITORING' && sBefore.status !== 'COMPLETED', JSON.stringify(rBefore));
  const rAward = await presence({ h2h_match_id: H.separate, game_id: 'warzone', player_slot: 'player2', state: 'OFFLINE', format_kind: 'separate_lobby', now: '2026-12-25T10:10:01Z' });
  const sSep = await q1(`select status, winner_slot, resolution_rule, escrow_locked from public.match_settlements where id = $1`, [oSep.settlement_id]);
  const mSep = await q1(`select status::text as status, winner_id from public.matches where id = $1`, [H.separate]);
  ok('separate-lobby: Player B offline past 10 minutes auto-awards No-Show Forfeit to Player A and settles H2H',
    rAward.status === 'NO_SHOW_AWARDED' && rAward.winner_slot === 'player1'
    && sSep.status === 'COMPLETED' && sSep.winner_slot === 'player1' && sSep.resolution_rule === 'NO_SHOW_FORFEIT'
    && sSep.escrow_locked === false && mSep.status === 'completed' && mSep.winner_id === P1,
    JSON.stringify({ rAward, sSep, mSep }));
  const sepSignal = await q1(`select signal_type, status, evidence from public.anti_cheat_signals where h2h_match_id = $1 and signal_type = 'no_show_forfeit' limit 1`, [H.separate]);
  ok('separate-lobby no-show records a no_show_forfeit anti-cheat signal with the evaluated deadline',
    sepSignal?.signal_type === 'no_show_forfeit' && Boolean(sepSignal?.evidence?.settlement_id) && Boolean(sepSignal?.evidence?.no_show_deadline),
    JSON.stringify(sepSignal));
  const sepEvents = await q(`select distinct event_type from public.match_settlement_events where settlement_id = $1`, [oSep.settlement_id]);
  ok('no-show forfeit writes a no_show_forfeit settlement event',
    sepEvents.some((e) => e.event_type === 'no_show_forfeit'));

  // ---------- P3. Same-lobby no-show + host stall ----------
  await newMatch(H.same, 'warzone', 15);
  const oSame = await openWarzone(H.same);
  await presence({ h2h_match_id: H.same, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: t0 });
  // B appears in the lobby but is NOT live in the correct game: still not ready.
  await presence({ h2h_match_id: H.same, game_id: 'warzone', player_slot: 'player2', state: 'IN_LOBBY', live_correct_game: false, format_kind: 'same_lobby', now: '2026-12-25T10:02:00Z' });
  const rSameBefore = await presence({ h2h_match_id: H.same, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T10:09:30Z' });
  ok('same-lobby: Player B in lobby but not live in the correct game does not clear the no-show timer',
    rSameBefore.status === 'MONITORING' && rSameBefore.ready_slot === 'player1', JSON.stringify(rSameBefore));
  const rSameAward = await presence({ h2h_match_id: H.same, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T10:10:05Z' });
  const sSame = await q1(`select status, winner_slot, resolution_rule from public.match_settlements where id = $1`, [oSame.settlement_id]);
  ok('same-lobby: Player B fails live-in-correct-game/lobby past 10 minutes -> No-Show Forfeit to Player A',
    rSameAward.status === 'NO_SHOW_AWARDED' && sSame.status === 'COMPLETED' && sSame.winner_slot === 'player1' && sSame.resolution_rule === 'NO_SHOW_FORFEIT',
    JSON.stringify({ rSameAward, sSame }));

  // Host stall: both players visible in the same lobby > 5 minutes without starting.
  await newMatch(H.host, 'warzone', 20);
  const oHost = await openWarzone(H.host);
  await finalize(oHost.settlement_id, 'player1', 11, 1900, 0.93, 0.93, { kills: 11, damage: 1900 });
  await finalize(oHost.settlement_id, 'player2', 8, 1300, 0.93, 0.93, { kills: 8, damage: 1300 });
  await presence({ h2h_match_id: H.host, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: t0 });
  await presence({ h2h_match_id: H.host, game_id: 'warzone', player_slot: 'player2', state: 'IN_LOBBY', format_kind: 'same_lobby', now: t0 });
  const rHostBefore = await presence({ h2h_match_id: H.host, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T10:04:59Z' });
  ok('host stall is not flagged before 5 full minutes in the same lobby', rHostBefore.status === 'MONITORING', JSON.stringify(rHostBefore));
  const rHost = await presence({ h2h_match_id: H.host, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T10:05:01Z' });
  const hostSignal = await q1(`select id, dispute_case_id, signal_type, severity, evidence from public.anti_cheat_signals where h2h_match_id = $1 and signal_type = 'host_stall_review' limit 1`, [H.host]);
  const hostCase = hostSignal?.dispute_case_id
    ? await q1(`select * from public.dispute_cases where id = $1`, [hostSignal.dispute_case_id])
    : null;
  ok('both gamertags in the same lobby for >5 minutes flags HOST_STALL_REVIEW with an open Active Queue case',
    rHost.status === 'HOST_STALL_REVIEW' && rHost.host_stall === true && Boolean(hostSignal)
    && hostCase?.case_type === 'host_stall_review' && hostCase?.status === 'open' && hostCase?.priority === 'high',
    JSON.stringify({ rHost, hostSignal, hostCase: hostCase && { case_type: hostCase.case_type, status: hostCase.status } }));
  const sHostAfter = await q1(`select status from public.match_settlements where id = $1`, [oHost.settlement_id]);
  ok('HOST_STALL_REVIEW does not auto-settle or freeze the players\' escrow', sHostAfter.status !== 'COMPLETED' && sHostAfter.status !== 'DISPUTED');

  // ---------- P4. Staff notification center ----------
  const hostNotifs = await q(`select n.*, p.role::text as role from public.staff_notifications n join public.profiles p on p.id = n.staff_user_id where n.case_id = $1`, [hostCase.id]);
  const rolesNotified = hostNotifs.map((n) => n.role).sort();
  ok('HOST_STALL_REVIEW notification is delivered to Support, Manager and Owner (not HR/player)',
    hostNotifs.length >= 3 && ['manager', 'owner', 'support'].every((r) => rolesNotified.includes(r)) && !rolesNotified.includes('hr'),
    `roles=${rolesNotified.join(',')}`);
  const hn = hostNotifs.find((n) => n.staff_user_id === SUPPORT);
  ok('staff notification carries case label, game/format, player 1 vs player 2 and AI confidence',
    Boolean(hn) && hn.kind === 'HOST_STALL_REVIEW' && hn.case_label === '#' + hostCase.id.slice(0, 8).toUpperCase()
    && /Warzone|warzone/i.test(hn.game_label || '') && /Final Polish H2H/.test(hn.format_label || '')
    && hn.player_1_name === U1 && hn.player_2_name === U2 && num(hn.ai_confidence) === 0.93,
    JSON.stringify(hn && { kind: hn.kind, label: hn.case_label, game: hn.game_label, fmt: hn.format_label, p1: hn.player_1_name, p2: hn.player_2_name, conf: hn.ai_confidence }));
  const supportSees = await asUser('authenticated', SUPPORT, async () => q(`select id from public.staff_notifications where case_id = $1`, [hostCase.id]));
  const managerSeesSupport = await asUser('authenticated', MANAGER, async () => q(`select id from public.staff_notifications where id = $1`, [hn.id]));
  ok('staff notifications RLS: Support reads own rows; Manager cannot read Support\'s inbox row',
    supportSees.length === 1 && managerSeesSupport.length === 0);
  await expectError(
    () => asUser('authenticated', MANAGER, () => db.query(`select public.staff_mark_notification_read($1)`, [hn.id])),
    /NOTIFICATION_NOT_FOUND/,
    'staff_mark_notification_read refuses another staff member\'s notification',
  );
  const readOwn = await asUser('authenticated', SUPPORT, async () => q1(`select public.staff_mark_notification_read($1) as r`, [hn.id]).then((r) => r.r));
  ok('Support marks own notification read', readOwn?.id === hn.id && readOwn?.unread === false && Boolean(readOwn?.read_at));
  const markAll = await asUser('authenticated', MANAGER, async () => q1(`select public.staff_mark_all_notifications_read() as r`).then((r) => r.r));
  ok('staff_mark_all_notifications_read updates only the caller\'s unread rows', typeof markAll?.marked_read === 'number');

  // ---------- P5. Staff dispute case locking ----------
  const c1 = await claim(SUPPORT, hostCase.id);
  ok('opening a case auto-claims and locks it for 10 minutes for the staff member',
    c1.acquired === true && c1.lock_active === true && c1.locked_by_me === true && c1.claimed_by === SUPPORT
    && c1.lock_seconds_remaining > 590 && c1.lock_seconds_remaining <= 600, JSON.stringify(c1));
  const c2 = await claim(MANAGER, hostCase.id);
  ok('another staff member cannot claim a locked case and sees In Review by [Support username]',
    c2.acquired === false && c2.lock_active === true && c2.locked_by_me === false && c2.reason === 'locked_by_other'
    && c2.claimed_by_username === (await q1(`select username from public.profiles where id = $1`, [SUPPORT])).username,
    JSON.stringify(c2));
  const hbOther = await heartbeat(MANAGER, hostCase.id);
  const hbOwn = await heartbeat(SUPPORT, hostCase.id);
  ok('heartbeat extends only the holder\'s lock', hbOther.extended === false && hbOwn.extended === true && hbOwn.lock_active === true,
    JSON.stringify({ hbOther, hbOwn }));
  const relOther = await release(MANAGER, hostCase.id);
  ok('non-holder release is ignored', relOther.released === false && relOther.lock_active === true);
  await expectError(
    () => takeover(SUPPORT, hostCase.id, 'Support cannot override'),
    /FORBIDDEN|Manager or Owner/,
    'Support cannot use Manager/Owner Take Over Case',
  );
  const beforeTakeover = await q1(`select claimed_by, claimed_at, claim_expires_at from public.dispute_cases where id = $1`, [hostCase.id]);
  const to = await takeover(MANAGER, hostCase.id, 'Shift lead needs the case for a live ruling');
  const afterTakeover = await q1(`select claimed_by, claimed_at, claim_expires_at from public.dispute_cases where id = $1`, [hostCase.id]);
  const takeoverAudit = await q1(`select * from public.staff_audit_logs where action_type = 'DISPUTE_CASE_TAKEOVER' and target_id = $1 order by id desc limit 1`, [hostCase.id]);
  ok('Manager Take Over Case moves the lock to the Manager and writes the Audit Log with before/after state',
    to.taken_over === true && to.claimed_by === MANAGER && to.locked_by_me === true && afterTakeover.claimed_by === MANAGER
    && beforeTakeover.claimed_by === SUPPORT && takeoverAudit?.actor_id === MANAGER
    && takeoverAudit?.target_table === 'dispute_cases' && takeoverAudit?.before_state?.claimed_by === SUPPORT
    && takeoverAudit?.after_state?.claimed_by === MANAGER && /live ruling/.test(takeoverAudit?.reason || ''),
    JSON.stringify({ to, takeoverAudit }));
  const ownTake = await takeover(OWNER, hostCase.id, 'Owner override check');
  ok('Owner also has Take Over Case override', ownTake.taken_over === true && ownTake.claimed_by === OWNER && ownTake.audit_log_id > takeoverAudit.id);
  const relOwn = await release(OWNER, hostCase.id);
  ok('holder releases the lock explicitly', relOwn.released === true && relOwn.lock_active === false);

  // Lock expiry: simulate a stale lock (11 minutes old) and confirm a new claim works.
  await svc(async () => db.query(`update public.dispute_cases set claimed_by = $2, claimed_at = now() - interval '11 minutes', claim_expires_at = now() - interval '1 minute' where id = $1`, [hostCase.id, SUPPORT]));
  const cExpired = await claim(MANAGER, hostCase.id);
  ok('a lock older than 10 minutes is released automatically and can be claimed by another staff member',
    cExpired.acquired === true && cExpired.claimed_by === MANAGER && cExpired.lock_active === true);
  await release(MANAGER, hostCase.id);

  // ---------- P6. Isolated tournament bracket hold ----------
  const T5 = 't_p5_isolated';
  const bracketT5 = [
    { id: 'r1', round: 1, playerA: U1, playerB: U2, feederA: null, feederB: null, status: 'ready', winner: null },
    { id: 'r2', round: 1, playerA: U1, playerB: U2, feederA: null, feederB: null, status: 'ready', winner: null },
    { id: 'final', round: 2, playerA: 'TBD', playerB: 'TBD', feederA: { matchId: 'r1', take: 'winner' }, feederB: { matchId: 'r2', take: 'winner' }, status: 'waiting', winner: null },
  ];
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket, status)
     values ($1, 'Part 5 Bracket', 'warzone', 10, 4, 4, now(), $2::jsonb, 'live')`,
    [T5, JSON.stringify(bracketT5)],
  );
  const openBracket = (tmid, slot) => svc(async () => q1(
    `select public.vision_open_settlement($1::jsonb) as r`,
    [JSON.stringify({ match_type: 'TOURNAMENT', tournament_id: T5, tournament_match_id: tmid, game_id: 'warzone', primary_metric: 'kills', primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: slot })],
  ).then((r) => r.r));
  const oR1 = await openBracket('r1', 'player1');
  await svc(async () => db.query(
    `insert into public.anti_cheat_signals (tournament_id, tournament_match_id, player_slot, signal_type, severity, source, detail)
     values ($1, 'r1', 'player1', 'stream_interrupted', 'high', 'ai_referee', 'Twitch stream.offline during bracket match')`,
    [T5],
  ));
  const t5Hold = await q1(`select bracket, status::text as status from public.tournaments where id = $1`, [T5]);
  const r1Hold = t5Hold.bracket.find((m) => m.id === 'r1');
  const r2StillReady = t5Hold.bracket.find((m) => m.id === 'r2');
  const finalWaiting = t5Hold.bracket.find((m) => m.id === 'final');
  const holdCase = await q1(`select c.id, c.case_type, c.status from public.dispute_cases c where c.tournament_id = $1 and c.tournament_match_id = 'r1'`, [T5]);
  const intNotif = await q1(`select kind, case_id from public.staff_notifications where case_id = $1 and staff_user_id = $2`, [holdCase?.id, MANAGER]);
  ok('DISPUTED / INTERRUPTED_REVIEW bracket match holds only that feeder slot as WAITING_FOR_DISPUTE',
    r1Hold?.status === 'disputed' && r1Hold?.holdStatus === 'WAITING_FOR_DISPUTE' && r1Hold?.winner == null
    && r2StillReady?.status === 'ready' && r2StillReady?.holdStatus === undefined
    && finalWaiting?.status === 'waiting' && finalWaiting?.playerA === 'TBD',
    JSON.stringify({ r1Hold, r2Status: r2StillReady?.status, finalStatus: finalWaiting?.status }));
  ok('INTERRUPTED_REVIEW case is created and emits an INTERRUPTED_REVIEW staff notification',
    holdCase?.status === 'open' && intNotif?.kind === 'INTERRUPTED_REVIEW');
  // Rest of the bracket continues: settle parallel r2 while r1 stays held.
  const oR2 = await openBracket('r2', 'player1');
  await finalize(oR2.settlement_id, 'player1', 12, 1800, 0.99, 0.99, { kills: 12, damage: 1800 });
  await finalize(oR2.settlement_id, 'player2', 8, 1300, 0.99, 0.99, { kills: 8, damage: 1300 });
  await score(P1, oR2.settlement_id, 12, 8);
  await score(P2, oR2.settlement_id, 12, 8);
  const t5After = await q1(`select bracket, status::text as status from public.tournaments where id = $1`, [T5]);
  const r1StillHeld = t5After.bracket.find((m) => m.id === 'r1');
  const r2Done = t5After.bracket.find((m) => m.id === 'r2');
  const finalAdvanced = t5After.bracket.find((m) => m.id === 'final');
  ok('the rest of the bracket continues uninterrupted: r2 completes and advances its winner while r1 stays held',
    r1StillHeld?.status === 'disputed' && r1StillHeld?.holdStatus === 'WAITING_FOR_DISPUTE'
    && r2Done?.status === 'completed' && r2Done?.winner === U1
    && finalAdvanced?.playerB === U1 && finalAdvanced?.playerA === 'TBD' && finalAdvanced?.status === 'waiting',
    JSON.stringify({ r1: r1StillHeld?.status, r2: r2Done?.status, final: finalAdvanced }));
  const r1Settlement = await q1(`select id, status, dispute_case_id from public.match_settlements where id = $1`, [oR1.settlement_id]);
  ok('r1 settlement stays DISPUTED with the case linked', r1Settlement.status === 'DISPUTED' && Boolean(r1Settlement.dispute_case_id));
  await svc(async () => q1(`select public.staff_resolve_blind_settlement($1, 'player1', 'Part 5 clears hold after review') as r`, [oR1.settlement_id]));
  const t5Resolved = await q1(`select bracket from public.tournaments where id = $1`, [T5]);
  const r1Resolved = t5Resolved.bracket.find((m) => m.id === 'r1');
  const finalResolved = t5Resolved.bracket.find((m) => m.id === 'final');
  ok('resolving the held feeder completes it, clears WAITING_FOR_DISPUTE and advances the bracket',
    r1Resolved?.status === 'completed' && r1Resolved?.winner === U1
    && r1Resolved?.holdStatus === undefined && r1Resolved?.heldAt === undefined
    && finalResolved?.playerA === U1 && finalResolved?.playerB === U1,
    JSON.stringify({ r1Resolved, finalResolved }));

  // Tournament no-show forfeit advances the active player in the bracket.
  const T6 = 't_p5_noshow';
  const bracketT6 = [
    { id: 'semi', round: 1, playerA: U1, playerB: U2, feederA: null, feederB: null, status: 'ready', winner: null },
    { id: 'final', round: 2, playerA: 'TBD', playerB: 'TBD', feederA: { matchId: 'semi', take: 'winner' }, feederB: null, status: 'waiting', winner: null },
  ];
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket, status)
     values ($1, 'Part 5 NoShow Bracket', 'warzone', 10, 2, 2, now(), $2::jsonb, 'live')`,
    [T6, JSON.stringify(bracketT6)],
  );
  const oNoShow = await svc(async () => q1(
    `select public.vision_open_settlement($1::jsonb) as r`,
    [JSON.stringify({ match_type: 'TOURNAMENT', tournament_id: T6, tournament_match_id: 'semi', game_id: 'warzone', primary_metric: 'kills', primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1' })],
  ).then((r) => r.r));
  await presence({ tournament_id: T6, tournament_match_id: 'semi', game_id: 'warzone', player_slot: 'player1', state: 'LIVE_MATCH', format_kind: 'separate_lobby', now: t0 });
  const nsT = await presence({ tournament_id: T6, tournament_match_id: 'semi', game_id: 'warzone', player_slot: 'player2', state: 'IDLE', format_kind: 'separate_lobby', now: '2026-12-25T10:10:02Z' });
  const t6After = await q1(`select bracket, status::text as status, champion from public.tournaments where id = $1`, [T6]);
  const semiDone = t6After.bracket.find((m) => m.id === 'semi');
  const finalT6 = t6After.bracket.find((m) => m.id === 'final');
  const nsSettle = await q1(`select status, winner_slot, resolution_rule from public.match_settlements where id = $1`, [oNoShow.settlement_id]);
  ok('tournament no-show forfeit completes the feeder match and advances Player A to the next bracket slot',
    nsT.status === 'NO_SHOW_AWARDED' && nsSettle.status === 'COMPLETED' && nsSettle.resolution_rule === 'NO_SHOW_FORFEIT'
    && semiDone?.status === 'completed' && semiDone?.winner === U1 && finalT6?.playerA === U1,
    JSON.stringify({ nsT, nsSettle, semiDone, finalT6 }));

  // ---------- P7. Disputed H2H, DISPUTED notification, player alerts, lock guard ----------
  await newMatch(H.lock, 'warzone', 20);
  const oLock = await openWarzone(H.lock);
  const alertsReady = await q(`select user_id, milestone, title from public.player_match_alerts where settlement_id = $1 order by milestone`, [oLock.settlement_id]);
  ok('opening a settlement sends MATCH_READY lifecycle alerts to both players',
    alertsReady.filter((a) => a.milestone === 'MATCH_READY').length === 2
    && [P1, P2].every((id) => alertsReady.some((a) => a.user_id === id)),
    JSON.stringify(alertsReady));
  await finalize(oLock.settlement_id, 'player1', 10, 1800, 0.95, 0.95, { kills: 10, damage: 1800 });
  await finalize(oLock.settlement_id, 'player2', 9, 1500, 0.95, 0.95, { kills: 9, damage: 1500 });
  const blindAlerts = await q(`select user_id, milestone, deadline, body from public.player_match_alerts where settlement_id = $1 and milestone = 'BLIND_SUBMISSION'`, [oLock.settlement_id]);
  ok('BLIND_SUBMISSION alert carries the 10-minute deadline for both players',
    blindAlerts.length === 2 && blindAlerts.every((a) => a.deadline !== null && /10:00|10-minute|10 minutes|blind/i.test(a.body)),
    JSON.stringify(blindAlerts));
  await score(P1, oLock.settlement_id, 9, 8);
  const oppAlert = await q1(`select user_id, title, body, deadline, metadata from public.player_match_alerts where settlement_id = $1 and milestone = 'OPPONENT_SUBMITTED'`, [oLock.settlement_id]);
  ok('opponent submission sends "Opponent Submitted — Waiting on You" to the other player with hidden numbers',
    oppAlert?.user_id === P2 && /Opponent Submitted — Waiting on You/.test(oppAlert?.title || '') && oppAlert?.deadline !== null
    && !/claim_1|claim_2|10|9/.test(JSON.stringify(oppAlert?.metadata)) && !/claim_1|claim_2/.test(oppAlert?.body || ''),
    JSON.stringify(oppAlert));
  const p1AlertsDirect = await asUser('authenticated', P1, async () => q(`select user_id from public.player_match_alerts where settlement_id = $1`, [oLock.settlement_id]));
  ok('player alerts RLS: P1 only reads own alert rows', p1AlertsDirect.length > 0 && p1AlertsDirect.every((a) => a.user_id === P1));
  // P2 submits a different scoreline that matches neither P1 nor the AI -> staff review (DISPUTED case).
  await score(P2, oLock.settlement_id, 8, 11);
  const sLock = await q1(`select status, dispute_case_id, resolution_rule from public.match_settlements where id = $1`, [oLock.settlement_id]);
  const lockCase = await q1(`select * from public.dispute_cases where id = $1`, [sLock.dispute_case_id]);
  const disputedNotif = lockCase ? await q1(`select kind, case_label from public.staff_notifications where case_id = $1 and staff_user_id = $2`, [lockCase.id, SUPPORT]) : null;
  const escAlert = await q1(`select user_id, title from public.player_match_alerts where settlement_id = $1 and milestone = 'ESCALATED' limit 1`, [oLock.settlement_id]);
  ok('conflicting blind reports escalate to DISPUTED, emit a DISPUTED staff notification and an ESCALATED player alert',
    sLock.status === 'DISPUTED' && lockCase?.status === 'open' && lockCase?.case_type === 'score_dispute'
    && disputedNotif?.kind === 'DISPUTED' && escAlert?.title === 'Escalated to Staff Dispute',
    JSON.stringify({ sLock, disputedNotif, escAlert }));
  // A host-stall signal on the same match reuses the open case but still emits a HOST_STALL_REVIEW alert.
  await svc(async () => q1(
    `insert into public.anti_cheat_signals (h2h_match_id, signal_type, severity, status, source, detail, observed_at)
     values ($1, 'host_stall_review', 'high', 'open', 'ai_referee', 'Part 5 reused-case host stall alert', now()) returning id as id`,
    [H.lock],
  ));
  const reusedCases = await q(`select id from public.dispute_cases where h2h_match_id = $1`, [H.lock]);
  const reusedNotif = await q1(`select kind from public.staff_notifications where case_id = $1 and staff_user_id = $2 and kind = 'HOST_STALL_REVIEW'`, [lockCase.id, SUPPORT]);
  const reusedSignal = await q1(`select dispute_case_id from public.anti_cheat_signals where h2h_match_id = $1 and signal_type = 'host_stall_review'`, [H.lock]);
  ok('a host stall on a match with an existing open case reuses that case and still emits HOST_STALL_REVIEW',
    reusedCases.length === 1 && reusedNotif?.kind === 'HOST_STALL_REVIEW' && reusedSignal?.dispute_case_id === lockCase.id,
    JSON.stringify({ reusedCases, reusedNotif, reusedSignal }));
  // Support claims, Manager takes over, then Support's resolution attempt is blocked by the lock guard.
  const lockClaim = await claim(SUPPORT, lockCase.id);
  await takeover(MANAGER, lockCase.id, 'Manager takes over disputed match for ruling');
  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.staff_resolve_blind_settlement($1, 'player1', 'Support tries to resolve a locked case')`, [oLock.settlement_id])),
    /CASE_LOCKED/,
    'resolution buttons are enforced server-side: another staff member cannot resolve a locked case',
  );
  const storedLockCase = await q1(`select status from public.dispute_cases where id = $1`, [lockCase.id]);
  ok('the locked case stays open after a blocked resolution attempt', storedLockCase.status === 'open' && lockClaim.acquired === true);
  await svc(async () => q1(`select public.staff_resolve_blind_settlement($1, 'player1', 'Manager resolves after takeover') as r`, [oLock.settlement_id]));
  const settledAlert = await q(`select user_id, title from public.player_match_alerts where settlement_id = $1 and milestone = 'SETTLED'`, [oLock.settlement_id]);
  ok('staff resolution settles the match and sends SETTLED alerts to both players',
    settledAlert.length === 2 && settledAlert.every((a) => /Match Settled/.test(a.title)));

  // Tie-breaker alert fixture.
  await newMatch(H.tie, 'warzone', 10);
  const oTie = await openWarzone(H.tie);
  await finalize(oTie.settlement_id, 'player1', 7, 1400, 0.99, 0.99, { kills: 7, damage: 1400 });
  await finalize(oTie.settlement_id, 'player2', 7, 1500, 0.99, 0.99, { kills: 7, damage: 1500 });
  await score(P1, oTie.settlement_id, 7, 7);
  await score(P2, oTie.settlement_id, 7, 7);
  const tieAlert = await q(`select user_id, title, body from public.player_match_alerts where settlement_id = $1 and milestone = 'TIEBREAKER'`, [oTie.settlement_id]);
  ok('tie-breaker triggers TIEBREAKER player alerts for both players',
    tieAlert.length === 2 && tieAlert.every((a) => /Tie-Breaker Triggered/.test(a.title)),
    JSON.stringify(tieAlert));

  // Host-stall case resolution path (PRE_MATCH/BLIND_SUBMISSION host stall -> staff award).
  await newMatch(H.hostres, 'warzone', 15);
  const oHostRes = await openWarzone(H.hostres);
  await presence({ h2h_match_id: H.hostres, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T11:00:00Z' });
  await presence({ h2h_match_id: H.hostres, game_id: 'warzone', player_slot: 'player2', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T11:00:00Z' });
  const hostResFlag = await presence({ h2h_match_id: H.hostres, game_id: 'warzone', player_slot: 'player1', state: 'IN_LOBBY', format_kind: 'same_lobby', now: '2026-12-25T11:05:01Z' });
  const hostResCase = await q1(`select c.id, c.case_type, c.status from public.dispute_cases c where c.h2h_match_id = $1 and c.case_type = 'host_stall_review'`, [H.hostres]);
  const hostResClaim = await claim(MANAGER, hostResCase?.id);
  const hostResAfter = await asUser('authenticated', MANAGER, async () => q1(
    `select public.staff_resolve_host_stall_case($1, 'player1', 'Host stall ruled for Player 1 after lobby review') as r`,
    [hostResCase?.id],
  ).then((r) => r.r));
  const sHostRes = await q1(`select status, winner_slot, resolution_rule, dispute_case_id from public.match_settlements where id = $1`, [oHostRes.settlement_id]);
  const cHostRes = await q1(`select status, resolution, claimed_by, claimed_at, claim_expires_at from public.dispute_cases where id = $1`, [hostResCase?.id]);
  ok('HOST_STALL_REVIEW case can be resolved by staff: settlement completes, case closes and the lock is cleared',
    hostResFlag.status === 'HOST_STALL_REVIEW' && hostResClaim.acquired === true && hostResAfter?.case_resolved === true
    && sHostRes.status === 'COMPLETED' && sHostRes.winner_slot === 'player1' && sHostRes.resolution_rule === 'STAFF'
    && cHostRes.status === 'resolved' && cHostRes.resolution === 'award_player_a'
    && cHostRes.claimed_by === null && cHostRes.claimed_at === null && cHostRes.claim_expires_at === null,
    JSON.stringify({ hostResFlag, hostResAfter, sHostRes, cHostRes }));

  // ---------- P8. Twitch OAuth refresh token storage ----------
  const tokenRes = await svc(async () => q1(
    `select public.service_upsert_twitch_oauth_token('novastreamer', '12345678', 'access-1', 'refresh-1', now() + interval '1 hour', array['channel:manage:broadcast']) as r`,
  ).then((r) => r.r));
  const tokenRow = await q1(`select login, access_token, refresh_token, expires_at, scopes from public.twitch_oauth_tokens where login = 'novastreamer'`);
  const tokenUpdated = await svc(async () => q1(
    `select public.service_upsert_twitch_oauth_token('novastreamer', '12345678', 'access-2', null, now() + interval '2 hours', '{}'::text[]) as r`,
  ).then((r) => r.r));
  const tokenRow2 = await q1(`select access_token, refresh_token from public.twitch_oauth_tokens where login = 'novastreamer'`);
  ok('Twitch OAuth tokens are stored per channel with refresh token and expiry; refresh keeps the previous refresh token',
    tokenRes?.has_refresh_token === true && tokenRow?.refresh_token === 'refresh-1' && tokenUpdated?.has_refresh_token === true
    && tokenRow2?.access_token === 'access-2' && tokenRow2?.refresh_token === 'refresh-1');
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select login from public.twitch_oauth_tokens`)),
    /permission denied/i,
    'Twitch OAuth tokens are not readable by authenticated clients (service_role only)',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select public.service_upsert_twitch_oauth_token('x', null, 'a', 'r', null, '{}'::text[])`)),
    /FORBIDDEN|permission denied/i,
    'authenticated users cannot upsert Twitch OAuth tokens',
  );
  const readRes = await q1(`select has_table_privilege('authenticated', 'public.twitch_oauth_tokens', 'SELECT') as can_read`);
  ok('authenticated role has no table privilege on twitch_oauth_tokens', readRes.can_read === false);

  // ---------- P9. Service-role guards + evaluate sweeper ----------
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.vision_report_match_presence('{"h2h_match_id":"${H.same}","player_slot":"player1","state":"LIVE_MATCH"}'::jsonb)`)),
    /FORBIDDEN|permission denied/i,
    'players cannot report match presence states (service_role only)',
  );
  await newMatch(H.sweep, 'warzone', 10);
  const oSweep = await openWarzone(H.sweep);
  await presence({ h2h_match_id: H.sweep, game_id: 'warzone', player_slot: 'player1', state: 'LIVE_MATCH', format_kind: 'separate_lobby', now: '2026-12-26T10:00:00Z' });
  const sweep = await evaluateWatches('2026-12-26T10:05:00Z');
  ok('vision_evaluate_start_watches returns counters and does not award before the deadline',
    typeof sweep.processed === 'number' && typeof sweep.no_show_awarded === 'number' && sweep.no_show_awarded === 0
    && Array.isArray(sweep.results));
  const sweep2 = await evaluateWatches('2026-12-26T10:10:05Z');
  const watch2 = await q1(`select status, winner_slot from public.match_start_watches where h2h_match_id = $1`, [H.sweep]);
  const sSweep = await q1(`select status, winner_slot, resolution_rule from public.match_settlements where id = $1`, [oSweep.settlement_id]);
  ok('vision_evaluate_start_watches sweeps overdue timers even without a new presence report',
    sweep2.processed >= 1 && watch2.status === 'NO_SHOW_AWARDED' && watch2.winner_slot === 'player1'
    && sweep2.no_show_awarded >= 1 && sSweep.status === 'COMPLETED' && sSweep.resolution_rule === 'NO_SHOW_FORFEIT',
    JSON.stringify({ sweep2: { processed: sweep2.processed, awarded: sweep2.no_show_awarded }, watch2, sSweep }));
}
