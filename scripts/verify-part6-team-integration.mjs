// Part 6 verification: 2v2 / 3v3 / 4v4 team-match integration on PGlite.
//   * schema/trigger team context, roster + payment mode + custom split
//   * team payout distribution for Mode A (captain-pays custom split) and
//     Mode B (equal split / individual buy-in) across 2v2, 3v3, 4v4
//   * 10% platform fee remains unchanged; escrow releases per paid share
//   * Winning Team ID dispatch through 3-way consensus, 10-min timeout and staff
//   * captain-only blind score + damage tie-breaker (teammates rejected)
//   * bracket tournament carries winning_team_id on advancement
export async function runPart6Checks({ db, asUser, ok, expectError, P1, P2, MANAGER }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const num = (v) => (v === null || v === undefined ? v : Number(v));
  const round2 = (v) => Math.round(Number(v) * 100) / 100;

  const T = {
    c1: 'ccccccc1-0000-4000-8000-000000000001',
    c2: 'ccccccc2-0000-4000-8000-000000000002',
    c3: 'ccccccc3-0000-4000-8000-000000000003',
    c4: 'ccccccc4-0000-4000-8000-000000000004',
    c5: 'ccccccc5-0000-4000-8000-000000000005',
    c6: 'ccccccc6-0000-4000-8000-000000000006',
  };
  for (const [i, uid] of Object.values(T).entries()) {
    await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing`, [uid, `teamp6_${i}@test.dev`]);
    await db.query(`update public.profiles set username = $2, twitch_username = $3, twitch_user_id = $4 where id = $1`, [
      uid, `TeamP6_${i + 1}`, `teamp6_${i + 1}`, `90000${i + 1}`,
    ]);
  }
  const teamA3 = [P1, T.c1, T.c2];
  const teamB3 = [P2, T.c3, T.c4];
  const teamA4 = [P1, T.c1, T.c2, T.c5];
  const teamB4 = [P2, T.c3, T.c4, T.c6];
  const allIds = [P1, P2, ...Object.values(T)];
  for (const uid of allIds) {
    await db.query(`update public.wallets set available_balance = 1000, locked_escrow_balance = 0 where user_id = $1`, [uid]);
  }

  // Deterministic names for bracket lookup.
  await db.query(`update public.profiles set username = 'TeamP6_Alpha' where id = $1`, [P1]);
  await db.query(`update public.profiles set username = 'TeamP6_Bravo' where id = $1`, [P2]);

  const svcCall = (sql, params = []) => svc(async () => q1(sql, params));
  const open = (payload) =>
    svcCall(`select public.vision_open_settlement($1::jsonb) as r`, [JSON.stringify(payload)]).then((r) => r.r);
  const finalize = (sid, slot, primary, dmg, conf, dmgConf, stats = {}) =>
    svcCall(`select public.vision_finalize_player($1, $2, $3, $4, $5, $6, $7::jsonb) as r`, [
      sid, slot, primary, dmg, conf, dmgConf, JSON.stringify(stats),
    ]).then((r) => r.r);
  const score = (uid, sid, mine, opp) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_score($1, $2, $3) as r`, [sid, mine, opp]).then((r) => r.r),
    );
  const damage = (uid, sid, dmg) =>
    asUser('authenticated', uid, async () =>
      q1(`select public.submit_blind_damage($1, $2) as r`, [sid, dmg]).then((r) => r.r),
    );
  const expiry = (sid) => svc(() => db.query(`update public.match_settlements set blind_deadline = now() - interval '1 second' where id = $1`, [sid]));
  const wallet = async (uid) => q1(`select available_balance, locked_escrow_balance from public.wallets where user_id = $1`, [uid]);
  const ledger = async (ref) => q1(`select amount, user_id, metadata from public.ledger_transactions where type = 'prize_payout' and reference = $1`, [ref]);
  const snap = async () => {
    const out = {};
    for (const uid of allIds) out[uid] = num((await wallet(uid)).available_balance);
    return out;
  };
  const delta = (before, after, uid) => round2(after[uid] - before[uid]);

  const seedMatch = async ({ id, format, mode, split, entry, teamA, teamB, paidA, paidB }) => {
    const size = Number(format[0]);
    const pot = round2(entry * size * 2);
    const rules = { team_payment_mode: mode, team_size: size, teammate_usernames: [] };
    if (split) rules.team_split = split;
    await db.query(
      `insert into public.matches (id, game_id, format_name, format, status, entry_fee, prize_pool, platform_fee_pct,
         player_a, player_b, team_size, team_payment_mode, team_split, rules_json)
       values ($1, 'g_airef_test', $2, $3, 'locked', $4, $5, 10, $6, $7, $8, $9, $10::jsonb, $11::jsonb)`,
      [id, `${format} Team Test`, format, entry, pot, teamA[0], teamB[0], size, mode, split ? JSON.stringify(split) : null, JSON.stringify(rules)],
    );
    for (const [side, team, paid] of [['A', teamA, paidA], ['B', teamB, paidB]]) {
      for (let i = 0; i < team.length; i += 1) {
        const uid = team[i];
        const prof = await q1(`select username, twitch_username from public.profiles where id = $1`, [uid]);
        const amount = i === 0 ? paid.captain : paid.teammate;
        await db.query(
          `insert into public.match_team_members (match_id, team_side, user_id, slot, role, username, gamertag, twitch_login, paid_amount)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, side, uid, i + 1, i === 0 ? 'captain' : 'teammate', prof.username, `GT_${prof.username}`, prof.twitch_username, amount],
        );
        if (amount > 0) {
          await db.query(`update public.wallets set locked_escrow_balance = locked_escrow_balance + $2 where user_id = $1`, [uid, amount]);
        }
      }
    }
  };

  // ---------- T1. Schema + privileges ----------
  const matchCols = (await q(`select column_name from information_schema.columns where table_schema='public' and table_name='matches'`)).map((r) => r.column_name);
  ok('matches gains team_size, team_payment_mode, team_split, team_roster, teammate3_id',
    ['team_size', 'team_payment_mode', 'team_split', 'team_roster', 'teammate3_id'].every((c) => matchCols.includes(c)));
  const settleCols = (await q(`select column_name from information_schema.columns where table_schema='public' and table_name='match_settlements'`)).map((r) => r.column_name);
  ok('match_settlements gains team_size, team_payment_mode, team_split, team_roster, team_winner_id',
    ['team_size', 'team_payment_mode', 'team_split', 'team_roster', 'team_winner_id'].every((c) => settleCols.includes(c)));
  const membersExists = await q1(`select to_regclass('public.match_team_members') is not null as ok`);
  ok('table public.match_team_members exists', membersExists.ok === true);
  const payoutFn = await q1(
    `select p.prosecdef, p.proacl::text as acl from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.oid = 'public.distribute_team_match_payout(uuid, uuid)'::regprocedure`,
  );
  ok('distribute_team_match_payout is SECURITY DEFINER and service_role only',
    Boolean(payoutFn) && payoutFn.prosecdef === true && /service_role=X/.test(payoutFn.acl || '')
    && !/authenticated=X/.test(payoutFn.acl || '') && !/anon=X/.test(payoutFn.acl || ''));
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.distribute_team_match_payout($1::uuid, $2::uuid)`, ['11111111-1111-4111-8111-111111111111', P1])),
    /permission denied|FORBIDDEN/i,
    'authenticated player cannot call distribute_team_match_payout directly',
  );

  // ---------- T2. 3v3 Mode A (Captain-Pay + custom split): 3-way consensus ----------
  const wA3 = await snap();
  const H = {
    modeA3: 'f6f6f6a1-0000-4000-8000-000000000001',
    modeB3: 'f6f6f6a2-0000-4000-8000-000000000002',
    modeA4: 'f6f6f6a3-0000-4000-8000-000000000003',
    modeB2: 'f6f6f6a4-0000-4000-8000-000000000004',
    tie2: 'f6f6f6a5-0000-4000-8000-000000000005',
    default2: 'f6f6f6a6-0000-4000-8000-000000000006',
  };
  await seedMatch({
    id: H.modeA3, format: '3v3', mode: 'captain_covers', split: { teammate1: 20, teammate2: 10 },
    entry: 10, teamA: teamA3, teamB: teamB3,
    paidA: { captain: 30, teammate: 0 }, paidB: { captain: 30, teammate: 0 },
  });
  const oA3 = await open({
    match_type: 'H2H', h2h_match_id: H.modeA3, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
    metadata: { team_roster: { player1: [{ user_id: P1, slot: 1, role: 'captain', gamertag: 'WatcherPartial' }], player2: [] } },
  });
  const sA3 = await q1(`select * from public.match_settlements where id = $1`, [oA3.settlement_id]);
  ok('3v3 settlement trigger fills team_size=3, Mode A, custom split and both 3-player rosters',
    Number(sA3.team_size) === 3 && sA3.team_payment_mode === 'captain_covers'
    && num(sA3.team_split?.teammate1) === 20 && num(sA3.team_split?.teammate2) === 10
    && sA3.team_roster?.player1?.length === 3 && sA3.team_roster?.player2?.length === 3
    && sA3.team_roster.player1[0].role === 'captain'
    && !JSON.stringify(sA3.team_roster).includes('WatcherPartial'), JSON.stringify(sA3.team_roster));
  await finalize(oA3.settlement_id, 'player1', 30, 6000, 0.98, 0.98, { kills: 30, damage: 6000, assists: 8 });
  await finalize(oA3.settlement_id, 'player2', 20, 4500, 0.98, 0.98, { kills: 20, damage: 4500, assists: 5 });
  await expectError(
    () => score(T.c1, oA3.settlement_id, 99, 0),
    /NOT_TEAM_CAPTAIN/i,
    '3v3 teammate cannot submit a blind score (captain-only)',
  );
  await score(P1, oA3.settlement_id, 30, 20);
  const resA3 = await score(P2, oA3.settlement_id, 30, 20);
  const mA3 = await q1(`select status::text as status, winner_id, winner_payout from public.matches where id = $1`, [H.modeA3]);
  const sA3After = await q1(`select status, winner_slot, team_winner_id from public.match_settlements where id = $1`, [oA3.settlement_id]);
  const feeA3 = await q1(`select amount from public.ledger_transactions where type = 'platform_fee' and reference = $1`, [`h2h-fee:${H.modeA3}`]);
  ok('3v3 Mode A settles by 3-way AI consensus with Winning Team ID = captain P1',
    resA3.status === 'COMPLETED' && mA3.status === 'completed' && mA3.winner_id === P1
    && sA3After.team_winner_id === P1 && num(mA3.winner_payout) === 54, JSON.stringify({ mA3, sA3After }));
  ok('3v3 Mode A keeps the 10% platform fee unchanged (pot 60 -> fee 6.00)', num(feeA3?.amount) === 6);
  const afterA3 = await snap();
  ok('3v3 Mode A custom split pays 20% / 10% to teammates and captain remainder (37.80 / 10.80 / 5.40)',
    delta(wA3, afterA3, P1) === 37.8 && delta(wA3, afterA3, T.c1) === 10.8 && delta(wA3, afterA3, T.c2) === 5.4
    && delta(wA3, afterA3, P2) === 0 && delta(wA3, afterA3, T.c3) === 0);
  ok('3v3 Mode A releases both captains\' full team escrow and leaves teammate escrow untouched',
    num((await wallet(P1)).locked_escrow_balance) === 0 && num((await wallet(P2)).locked_escrow_balance) === 0);

  // ---------- T3. 3v3 Mode B (Equal Split / Individual Buy-In): 3-way consensus ----------
  const wB3 = await snap();
  await seedMatch({
    id: H.modeB3, format: '3v3', mode: 'split_entry', split: null,
    entry: 10, teamA: teamA3, teamB: teamB3,
    paidA: { captain: 10, teammate: 10 }, paidB: { captain: 10, teammate: 10 },
  });
  const oB3 = await open({
    match_type: 'H2H', h2h_match_id: H.modeB3, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  await finalize(oB3.settlement_id, 'player1', 21, 4000, 0.97, 0.97, { kills: 21, damage: 4000 });
  await finalize(oB3.settlement_id, 'player2', 33, 5500, 0.97, 0.97, { kills: 33, damage: 5500 });
  await score(P1, oB3.settlement_id, 21, 33);
  const resB3 = await score(P2, oB3.settlement_id, 21, 33);
  ok('3v3 Mode B settles for the winning team (P2) and stores team_winner_id = P2',
    resB3.status === 'COMPLETED' && resB3.winner_slot === 'player2'
    && (await q1(`select team_winner_id from public.match_settlements where id = $1`, [oB3.settlement_id])).team_winner_id === P2);
  const afterB3 = await snap();
  ok('3v3 Mode B equal split: every member of the winning team receives 18.00 from the 54.00 net prize',
    delta(wB3, afterB3, P2) === 18 && delta(wB3, afterB3, T.c3) === 18 && delta(wB3, afterB3, T.c4) === 18
    && delta(wB3, afterB3, T.c1) === 0);
  ok('3v3 Mode B releases each winning member\'s own 10.00 entry escrow share',
    num((await wallet(P2)).locked_escrow_balance) === 0
    && num((await wallet(T.c3)).locked_escrow_balance) === 0
    && num((await wallet(T.c4)).locked_escrow_balance) === 0
    && num((await wallet(T.c1)).locked_escrow_balance) === 0);

  // ---------- T4. 4v4 Mode A custom split: 10-minute timeout ----------
  const wA4 = await snap();
  await seedMatch({
    id: H.modeA4, format: '4v4', mode: 'captain_covers', split: { teammate1: 10, teammate2: 10, teammate3: 10 },
    entry: 10, teamA: teamA4, teamB: teamB4,
    paidA: { captain: 40, teammate: 0 }, paidB: { captain: 40, teammate: 0 },
  });
  const oA4 = await open({
    match_type: 'H2H', h2h_match_id: H.modeA4, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  await finalize(oA4.settlement_id, 'player1', 44, 8000, 0.96, 0.96, { kills: 44, damage: 8000 });
  await finalize(oA4.settlement_id, 'player2', 25, 5000, 0.96, 0.96, { kills: 25, damage: 5000 });
  await score(P1, oA4.settlement_id, 44, 25);
  await expiry(oA4.settlement_id);
  const sweep = await svcCall(`select public.expire_blind_settlements() as r`).then((r) => r.r);
  const feeA4 = await q1(`select amount from public.ledger_transactions where type = 'platform_fee' and reference = $1`, [`h2h-fee:${H.modeA4}`]);
  ok('4v4 timeout auto-settlement completes the match and passes Winning Team ID into team payout',
    sweep.completed >= 1
    && (await q1(`select status::text as status, winner_id from public.matches where id = $1`, [H.modeA4])).winner_id === P1,
    JSON.stringify(sweep));
  const afterA4 = await snap();
  ok('4v4 Mode A keeps 10% fee (pot 80 -> fee 8.00) and pays 10/10/10% teammates + 50.40 captain remainder',
    num(feeA4?.amount) === 8
    && delta(wA4, afterA4, P1) === 50.4 && delta(wA4, afterA4, T.c1) === 7.2 && delta(wA4, afterA4, T.c2) === 7.2
    && delta(wA4, afterA4, T.c5) === 7.2 && delta(wA4, afterA4, T.c3) === 0);

  // ---------- T5. 2v2 Mode B: Staff Dispute resolution ----------
  const wB2 = await snap();
  const teamA2 = [P1, T.c1];
  const teamB2 = [P2, T.c3];
  await seedMatch({
    id: H.modeB2, format: '2v2', mode: 'split_entry', split: null,
    entry: 25, teamA: teamA2, teamB: teamB2,
    paidA: { captain: 25, teammate: 25 }, paidB: { captain: 25, teammate: 25 },
  });
  const oB2 = await open({
    match_type: 'H2H', h2h_match_id: H.modeB2, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  await finalize(oB2.settlement_id, 'player1', 12, 3000, 0.99, 0.99, { kills: 12, damage: 3000 });
  await finalize(oB2.settlement_id, 'player2', 18, 3500, 0.99, 0.99, { kills: 18, damage: 3500 });
  await asUser('authenticated', P1, async () => q1(`select public.submit_blind_score($1, 17, 12)`, [oB2.settlement_id]));
  await asUser('authenticated', P2, async () => q1(`select public.dispute_blind_settlement($1, 'Score disagreement on stream')`, [oB2.settlement_id]));
  const staffRes = await asUser('authenticated', MANAGER, async () =>
    q1(`select public.staff_resolve_blind_settlement($1, 'player2', 'VOD confirmed team B') as r`, [oB2.settlement_id]).then((r) => r.r),
  );
  const sB2 = await q1(`select status, winner_slot, team_winner_id from public.match_settlements where id = $1`, [oB2.settlement_id]);
  const feeB2 = await q1(`select amount from public.ledger_transactions where type = 'platform_fee' and reference = $1`, [`h2h-fee:${H.modeB2}`]);
  const completionEvt = await q1(
    `select payload from public.match_settlement_events where settlement_id = $1 and event_type = 'completed' order by created_at desc limit 1`,
    [oB2.settlement_id],
  );
  ok('Staff dispute resolution passes Winning Team ID (P2) into the 2v2 payout path',
    staffRes.status === 'COMPLETED' && sB2.status === 'COMPLETED' && sB2.team_winner_id === P2
    && completionEvt?.payload?.winning_team_id === P2, JSON.stringify({ staffRes, sB2, payload: completionEvt?.payload }));
  const afterB2 = await snap();
  ok('2v2 Mode B keeps 10% fee (pot 100 -> fee 10.00) and splits 45.00 / 45.00 equally',
    num(feeB2?.amount) === 10
    && delta(wB2, afterB2, P2) === 45 && delta(wB2, afterB2, T.c3) === 45
    && delta(wB2, afterB2, P1) === 0 && delta(wB2, afterB2, T.c1) === 0);

  // ---------- T6. 2v2 Mode A tie-breaker: teammate rejected, captains settle damage ----------
  const wTie = await snap();
  await seedMatch({
    id: H.tie2, format: '2v2', mode: 'captain_covers', split: { teammateSharePct: 25 },
    entry: 25, teamA: teamA2, teamB: teamB2,
    paidA: { captain: 50, teammate: 0 }, paidB: { captain: 50, teammate: 0 },
  });
  const oTie = await open({
    match_type: 'H2H', h2h_match_id: H.tie2, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  await finalize(oTie.settlement_id, 'player1', 20, 5000, 0.98, 0.98, { kills: 20, damage: 5000 });
  await finalize(oTie.settlement_id, 'player2', 20, 4200, 0.98, 0.92, { kills: 20, damage: 4200 });
  await score(P1, oTie.settlement_id, 20, 20);
  const tieRes = await score(P2, oTie.settlement_id, 20, 20);
  ok('tied 2v2 primary score opens TIEBREAKER_DAMAGE', tieRes.status === 'TIEBREAKER_DAMAGE', JSON.stringify(tieRes));
  await expectError(
    () => damage(T.c1, oTie.settlement_id, 9999),
    /NOT_TEAM_CAPTAIN/i,
    '2v2 teammate cannot submit the damage tie-breaker (captain-only)',
  );
  await damage(P1, oTie.settlement_id, 5000);
  const tieDone = await damage(P2, oTie.settlement_id, 4200);
  ok('captains settle the damage tie-breaker for the Winning Team ID (P1)',
    tieDone.status === 'COMPLETED' && tieDone.winner_slot === 'player1'
    && (await q1(`select team_winner_id from public.match_settlements where id = $1`, [oTie.settlement_id])).team_winner_id === P1);
  const afterTie = await snap();
  ok('2v2 Mode A legacy 25% teammate custom split pays 22.50 teammate and 67.50 captain from 90.00 net',
    delta(wTie, afterTie, P1) === 67.5 && delta(wTie, afterTie, T.c1) === 22.5 && delta(wTie, afterTie, P2) === 0);

  // ---------- T7. Bracket tournament: winning team ID recorded on advancement ----------
  const TB = 't_teamp6_bracket';
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at, bracket)
     values ($1, 'Team P6 Bracket', 'g_airef_test', 10, 8, 4, now(),
       $2::jsonb)`,
    [TB, JSON.stringify([{
      id: 'bm-team-1', playerA: 'TeamP6_Alpha', playerB: 'TeamP6_Bravo',
      feederA: null, feederB: null, status: 'ready', winner: null,
      teamSize: 3, paymentMode: 'captain_covers', teamSplit: { teammate1: 20, teammate2: 20 },
    }])],
  );
  const roster = {
    player1: [
      { user_id: P1, slot: 1, role: 'captain', username: 'TeamP6_Alpha', gamertag: 'Alpha3', twitch_login: 'alpha3' },
      { user_id: T.c1, slot: 2, role: 'teammate', username: 'TeamP6_2', gamertag: 'MateA2', twitch_login: 'matea2' },
      { user_id: '1001', slot: 3, role: 'teammate', username: 'TeamP6_3', gamertag: 'MateA3', twitch_login: 'matea3' },
    ],
    player2: [
      { user_id: P2, slot: 1, role: 'captain', username: 'TeamP6_Bravo', gamertag: 'Bravo3', twitch_login: 'bravo3' },
      { user_id: T.c3, slot: 2, role: 'teammate', username: 'TeamP6_4', gamertag: 'MateB2', twitch_login: 'mateb2' },
      { user_id: T.c4, slot: 3, role: 'teammate', username: 'TeamP6_5', gamertag: 'MateB3', twitch_login: 'mateb3' },
    ],
  };
  const oTB = await open({
    match_type: 'TOURNAMENT', tournament_id: TB, tournament_match_id: 'bm-team-1', game_id: 'g_airef_test',
    primary_metric: 'kills', primary_label: 'KILLS', secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage',
    player_slot: 'player1', player_1_gamertag: 'Alpha3', player_2_gamertag: 'Bravo3',
    player_1_id: P1, player_2_id: P2, team_size: 3, team_payment_mode: 'captain_covers',
    team_split: { teammate1: 20, teammate2: 20 }, team_gamertags: ['Alpha3', 'MateA2', 'MateA3'],
    metadata: { team_size: 3, team_payment_mode: 'captain_covers', team_split: { teammate1: 20, teammate2: 20 }, team_roster: roster, team_gamertags: ['Alpha3', 'MateA2', 'MateA3'] },
  });
  const sTB = await q1(`select team_size, team_payment_mode, team_roster from public.match_settlements where id = $1`, [oTB.settlement_id]);
  ok('bracket tournament settlement stores the 3v3 team roster + payment mode from the watcher payload',
    Number(sTB.team_size) === 3 && sTB.team_payment_mode === 'captain_covers'
    && sTB.team_roster?.player1?.length === 3 && sTB.team_roster?.player2?.length === 3);
  await finalize(oTB.settlement_id, 'player1', 31, 6100, 0.98, 0.98, { kills: 31, damage: 6100 });
  await finalize(oTB.settlement_id, 'player2', 22, 4800, 0.98, 0.98, { kills: 22, damage: 4800 });
  await score(P1, oTB.settlement_id, 31, 22);
  await score(P2, oTB.settlement_id, 31, 22);
  const tAfter = await q1(`select bracket, champion from public.tournaments where id = $1`, [TB]);
  const sTBafter = await q1(`select status, winner_slot, team_winner_id from public.match_settlements where id = $1`, [oTB.settlement_id]);
  const bEvt = await q1(
    `select payload from public.match_settlement_events where settlement_id = $1 and event_type = 'bracket_advanced' order by created_at desc limit 1`,
    [oTB.settlement_id],
  );
  ok('bracket settlement advances the winning team and records Winning Team ID (P1) on settlement + event',
    sTBafter.status === 'COMPLETED' && sTBafter.team_winner_id === P1
    && tAfter.bracket?.[0]?.winner === 'TeamP6_Alpha' && tAfter.champion === 'TeamP6_Alpha'
    && bEvt?.payload?.winning_team_id === P1, JSON.stringify({ sTBafter, b: tAfter.bracket, e: bEvt?.payload }));

  // ---------- T8. Roster RLS: participant sees own row, outsider sees none ----------
  const ownCount = await asUser('authenticated', T.c1, async () =>
    q1(`select count(*)::int as n from public.match_team_members where match_id = $1`, [H.modeA3]),
  );
  const outsiderCount = await asUser('authenticated', T.c6, async () =>
    q1(`select count(*)::int as n from public.match_team_members where match_id = $1`, [H.modeA3]),
  );
  ok('match_team_members RLS lets a registered member read their match and hides it from outsiders',
    ownCount.n === 6 && outsiderCount.n === 0, JSON.stringify({ own: ownCount.n, outsider: outsiderCount.n }));

  // ---------- T9. create / join / pay_team_entry entry flow (Mode A + Mode B) ----------
  const issueReceipt = (uid) =>
    svcCall(
      `select public.issue_geo_verification_receipt($1::uuid, 'TX', true,
         '{\"paid_h2h\":true,\"dynamic_paid_tournaments\":true,\"guaranteed_paid_tournaments\":true,\"free_tournaments\":true}'::jsonb) as r`,
      [uid],
    ).then((r) => r.r);
  for (const uid of [P1, P2, T.c1, T.c2, T.c3, T.c4]) await issueReceipt(uid);
  const asU = (uid, fn) => asUser('authenticated', uid, fn);
  const createMatch = (uid, format, fee, rules) =>
    asU(uid, async () =>
      q1(
        `select public.create_h2h_match($1::text, $2::text, $3::text, $4::numeric, $5::jsonb, $6::text, $7::text, $8::text[]) as r`,
        ['g_airef_test', `P6 ${format}`, format, fee, JSON.stringify(rules), null, null, null],
      ).then((r) => r.r),
    );
  const joinMatch = (uid, matchId, teammate) =>
    asU(uid, async () =>
      q1(`select public.join_h2h_match($1::uuid, $2::text, $3::text) as r`, [matchId, null, teammate]).then((r) => r.r),
    );
  const payShare = (uid, matchId) =>
    asU(uid, async () => q1(`select public.pay_team_entry($1::uuid) as r`, [matchId]).then((r) => r.r));

  const createdB = await createMatch(P1, '3v3', 10, {
    team_payment_mode: 'split_entry',
    teammate_usernames: ['TeamP6_1', 'TeamP6_2'],
  });
  const newBId = createdB.match_id;
  ok('create_h2h_match accepts 3v3 Mode B and locks the captain\'s equal share only',
    createdB.status === 'open' && Number(createdB.team_size) === 3 && createdB.payment_mode === 'split_entry'
    && num(createdB.stake) === 10 && num(createdB.prize_pool) === 60
    && createdB.team_roster?.player1?.length === 3 && createdB.team_split === null, JSON.stringify(createdB));
  const payC1 = await payShare(T.c1, newBId);
  await expectError(() => joinMatch(P2, newBId, 'TeamP6_3,TeamP6_4'), /TEAM_ENTRY_UNPAID/i,
    'join_h2h_match blocks the opponent while a Mode B team A share is unpaid');
  const payC2 = await payShare(T.c2, newBId);
  ok('pay_team_entry collects 3v3 Mode B teammate shares and reports team entry readiness',
    payC1.status === 'paid' && num(payC1.share) === 10 && payC1.team_entry_ready === false
    && payC2.status === 'paid' && num(payC2.share) === 10 && payC2.team_entry_ready === true,
    JSON.stringify({ payC1, payC2 }));
  const joinedB = await joinMatch(P2, newBId, 'TeamP6_3,TeamP6_4');
  ok('join_h2h_match accepts comma-separated teammates for 3v3 Mode B and locks the match',
    joinedB.status === 'locked' && Number(joinedB.team_size) === 3 && joinedB.payment_mode === 'split_entry'
    && num(joinedB.stake) === 10 && joinedB.team_roster?.player2?.length === 3, JSON.stringify(joinedB));
  const payC3 = await payShare(T.c3, newBId);
  const payC4 = await payShare(T.c4, newBId);
  const newBRow = await q1(`select team_payment_mode, team_roster, team_split from public.matches where id = $1`, [newBId]);
  const paidA = await q1(`select sum(paid_amount) as s from public.match_team_members where match_id = $1 and team_side = 'A'`, [newBId]);
  const paidB = await q1(`select sum(paid_amount) as s from public.match_team_members where match_id = $1 and team_side = 'B'`, [newBId]);
  ok('3v3 Mode B team entry is fully paid (30 per side) and rosters are persisted on the match',
    payC3.team_entry_ready === false && payC4.team_entry_ready === true
    && num(paidA.s) === 30 && num(paidB.s) === 30
    && newBRow.team_payment_mode === 'split_entry' && newBRow.team_roster?.player2?.length === 3,
    JSON.stringify({ payC3, payC4, paidA, paidB }));

  const createdA = await createMatch(P1, '2v2', 25, {
    team_payment_mode: 'captain_covers',
    teammate_usernames: ['TeamP6_1'],
    team_split: { teammate1: 25 },
  });
  const newAId = createdA.match_id;
  const joinedA = await joinMatch(P2, newAId, 'TeamP6_3');
  const newAMembers = await q(
    `select team_side, role, paid_amount from public.match_team_members where match_id = $1 order by team_side, slot`,
    [newAId],
  );
  ok('create/join 2v2 Mode A charges each captain the full team entry and keeps the custom split',
    createdA.payment_mode === 'captain_covers' && num(createdA.stake) === 50
    && num(createdA.team_split?.teammate1) === 25 && joinedA.status === 'locked' && num(joinedA.stake) === 50
    && newAMembers.length === 4
    && newAMembers.filter((m) => m.role === 'captain').every((m) => num(m.paid_amount) === 50)
    && newAMembers.filter((m) => m.role === 'teammate').every((m) => num(m.paid_amount) === 0),
    JSON.stringify({ createdA, joinedA, members: newAMembers }));
  await expectError(
    () => createMatch(P1, '2v2', 10, { team_payment_mode: 'captain_covers', teammate_usernames: ['TeamP6_1'], team_split: { teammate1: 70, teammate2: 40 } }),
    /INVALID_TEAM_SPLIT/i,
    'create_h2h_match rejects custom team split percentages that total more than 100%',
  );
  await expectError(
    () => createMatch(P1, '2v2', 10, { team_payment_mode: 'captain_covers', teammate_usernames: ['TeamP6_1'], team_split: { teammate1: 'abc' } }),
    /INVALID_TEAM_SPLIT/i,
    'create_h2h_match rejects non-numeric custom split strings',
  );
  await expectError(
    () => createMatch(P1, '5v5', 10, { team_payment_mode: 'split_entry', teammate_usernames: ['TeamP6_1'] }),
    /INVALID_FORMAT/i,
    'create_h2h_match rejects formats other than 1v1/2v2/3v3/4v4',
  );

  // ---------- T10. 2v2 Mode A missing split defaults teammate share to 0% (legacy JS math) ----------
  const wDefault = await snap();
  await seedMatch({
    id: H.default2, format: '2v2', mode: 'captain_covers', split: null,
    entry: 25, teamA: teamA2, teamB: teamB2,
    paidA: { captain: 50, teammate: 0 }, paidB: { captain: 50, teammate: 0 },
  });
  const oDefault = await open({
    match_type: 'H2H', h2h_match_id: H.default2, game_id: 'g_airef_test', primary_metric: 'kills', primary_label: 'KILLS',
    secondary_label: 'DAMAGE', tie_breaker_kind: 'battle_damage', player_slot: 'player1',
  });
  await finalize(oDefault.settlement_id, 'player1', 40, 5000, 0.98, 0.98, { kills: 40, damage: 5000 });
  await finalize(oDefault.settlement_id, 'player2', 15, 3000, 0.98, 0.98, { kills: 15, damage: 3000 });
  await score(P1, oDefault.settlement_id, 40, 15);
  await score(P2, oDefault.settlement_id, 40, 15);
  const afterDefault = await snap();
  ok('2v2 Mode A with no custom split gives the full 90.00 net prize to the captain (teammate 0%)',
    delta(wDefault, afterDefault, P1) === 90 && delta(wDefault, afterDefault, T.c1) === 0
    && delta(wDefault, afterDefault, P2) === 0, JSON.stringify({ p1: delta(wDefault, afterDefault, P1), mate: delta(wDefault, afterDefault, T.c1) }));
}
