// Part 7 verification: Player Profile Page + Staff / HR / Manager / Owner Player Inspector.
//   * schema/RLS/grants: staff-only discipline + compliance tables; players get zero rows
//   * public get_player_profile(): public identity, career stats, per-game stats from
//     settled AI stats + match_telemetry, match history, 7-day clips, zero discipline leakage
//   * gamertag update + history + active match/tournament lock + Twitch lock state
//   * staff directory search (username, gamertag, Twitch login/ID, email, user id) + role gate
//   * staff inspector: discipline counter/risk/log, Twitch/device flags, exact withdrawal
//     quote parity, match audit trail (blind submissions vs AI readings, ledger, dispute cases)
//   * manual warning/strike + suspend/ban/reinstate gates and immutable Audit Log rows
export async function runPart7Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT }) {
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const num = (v) => (v === null || v === undefined ? v : Number(v));
  const round2 = (v) => Math.round(Number(v) * 100) / 100;

  const A = 'e7e7e7a1-0000-4000-8000-000000000001';
  const B = 'e7e7e7a2-0000-4000-8000-000000000002';
  const C = 'e7e7e7a3-0000-4000-8000-000000000003';
  const HR = '66666666-6666-4666-8666-666666666666';
  const M = 'e7e7e7b1-0000-4000-8000-000000000011'; // H2H match A vs B
  const TDONE = 't_p7_profile_bracket';
  const TLIVE = 't_p7_profile_lock';
  const CASE = 'e7e7e7c1-0000-4000-8000-000000000021';

  // ---------- 1) Fixtures ----------
  for (const [uid, email, username] of [
    [A, 'profileace7@test.dev', 'ProfileAce'],
    [B, 'profilerival7@test.dev', 'ProfileRival'],
    [C, 'profilethird7@test.dev', 'ProfileThird'],
  ]) {
    await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing`, [uid, email]);
    await db.query(`update public.profiles set username = $2 where id = $1`, [uid, username]);
  }
  // Ensure staff accounts are active for the role gate tests.
  await db.query(`update public.profiles set role = 'hr', staff_status = 'active' where id = $1`, [HR]);
  await db.query(`update public.profiles set role = 'support', staff_status = 'active' where id = $1`, [SUPPORT]);
  await db.query(`update public.profiles set role = 'manager', staff_status = 'active' where id = $1`, [MANAGER]);

  await db.query(
    `update public.profiles
     set in_game_gamertag = 'AceTag#42', twitch_username = 'profileace', twitch_user_id = '7700001',
         twitch_broadcaster_type = 'affiliate', twitch_account_created_at = now() - interval '2 years',
         twitch_avatar_url = 'https://example.test/ace.png', display_name = 'Ace Display',
         skill_rating = 1420, mmr_rating = 1450, wins = 0, losses = 0,
         created_at = now() - interval '200 days'
     where id = $1`, [A],
  );
  await db.query(
    `update public.profiles set in_game_gamertag = 'RivalTag#9', twitch_username = 'profilerival', twitch_user_id = '7700002'
     where id = $1`, [B],
  );
  await db.query(
    `update public.profiles set in_game_gamertag = 'ThirdTag#7', twitch_username = 'profilethird', twitch_user_id = '7700003'
     where id = $1`, [C],
  );
  await db.query(`update public.wallets set available_balance = 120, play_credits_balance = 10, locked_escrow_balance = 25, pending_ach_balance = 0 where user_id = $1`, [A]);
  await db.query(`update public.wallets set available_balance = 120, play_credits_balance = 0, locked_escrow_balance = 0 where user_id = $1`, [B]);
  await db.query(`update public.wallets set available_balance = 50, play_credits_balance = 0, locked_escrow_balance = 0 where user_id = $1`, [C]);

  await db.query(
    `insert into public.vip_memberships (user_id, status, plan_name, price_monthly, started_at, renews_at)
     values ($1, 'active', 'VIP Gold', 19.99, now() - interval '30 days', now() + interval '30 days')
     on conflict (user_id) do update set status = 'active', plan_name = 'VIP Gold'`, [A],
  );

  await db.query(
    `insert into public.twitch_oauth_tokens (login, twitch_user_id, access_token, refresh_token, scopes)
     values ('profileace', '7700001', 'super-secret-access-token', 'super-secret-refresh-token',
             array['clips:edit', 'channel:manage:broadcast'])
     on conflict (login) do update set access_token = excluded.access_token, scopes = excluded.scopes`,
  );

  // Completed H2H match + AI settlement + blind submissions + ledger + clips.
  await db.query(
    `insert into public.matches (id, game_id, game_title, format_name, format, status, entry_fee, prize_pool,
       platform_fee_pct, player_a, player_b, winner_id, player_a_score, player_b_score, completed_at, created_at)
     values ($1, 'g_airef_test', 'AI Ref Test Game', 'Profile Test 1v1', '1v1', 'completed', 25, 50, 10,
       $2, $3, $2, 30, 20, now() - interval '1 day', now() - interval '2 days')`,
    [M, A, B],
  );
  await db.query(
    `insert into public.match_settlements (scope_key, match_type, h2h_match_id, game_id, status,
       primary_metric, primary_label, secondary_label, tie_breaker_kind, player_1_id, player_2_id,
       ai_1_primary, ai_2_primary, ai_1_damage, ai_2_damage, ai_confidence, ai_damage_confidence,
       ai_stats, winner_slot, resolution_rule, finalized_at, revealed_at)
     values ($1, 'H2H', $2, 'g_airef_test', 'COMPLETED', 'kills', 'KILLS', 'DAMAGE', 'battle_damage',
       $3, $4, 30, 20, 6000, 4500, 0.97, 0.96,
       $5::jsonb, 'player1', 'THREE_WAY_MATCH', now() - interval '1 day', now() - interval '1 day')`,
    [
      `h2h:${M}`, M, A, B,
      JSON.stringify({
        player1: { secondary_stats: { kills: 30, damage: 6000, assists: 8, contracts: 2, points: 15 } },
      }),
    ],
  );
  const sid = (await q1(`select id from public.match_settlements where h2h_match_id = $1`, [M])).id;
  await db.query(
    `insert into public.blind_submissions (settlement_id, round_no, phase, player_slot, claim_1, claim_2, submitted_at)
     values ($1, 0, 'primary', 'player1', 30, 20, now() - interval '23 hours'),
            ($1, 0, 'primary', 'player2', 30, 20, now() - interval '22 hours')`,
    [sid],
  );
  await db.query(
    `insert into public.ledger_transactions (user_id, type, amount, status, reference, title, detail, metadata, posted_at)
     values ($1, 'entry_lock', -25, 'posted', $2, 'Match entry', 'Escrowed entry fee',
             jsonb_build_object('match_id', $3::uuid), now() - interval '2 days'),
            ($1, 'prize_payout', 45, 'posted', $4, 'Match prize', 'Paid to Available Cash',
             jsonb_build_object('match_id', $3::uuid), now() - interval '1 day'),
            ($5, 'entry_lock', -25, 'posted', $6, 'Match entry', 'Escrowed entry fee',
             jsonb_build_object('match_id', $3::uuid), now() - interval '2 days')`,
    [A, `h2h:${M}:${A}`, M, `h2h-payout:${M}`, B, `h2h:${M}:${B}`],
  );
  await db.query(
    `insert into public.ai_evidence_artifacts (h2h_match_id, artifact_type, source, url, twitch_clip_id,
       video_seconds, label, player_slot, created_at)
     values ($1, 'clip', 'ai_referee', 'https://cdn.example.test/highlight.mp4', 'HighlightClip7', 10, 'AI Highlight', 'player1', now() - interval '2 hours'),
            ($1, 'clip', 'ai_referee', 'https://cdn.example.test/old.mp4', 'OldClip7', 10, 'Old clip', 'player1', now() - interval '8 days'),
            ($1, 'frame', 'ai_referee', 'https://cdn.example.test/frame.png', null, null, 'Frame', 'player1', now() - interval '1 hour')`,
    [M],
  );
  const recentClip = await q1(
    `insert into public.ai_evidence_artifacts (h2h_match_id, artifact_type, source, url, twitch_clip_id, video_seconds, label, player_slot)
     values ($1, 'clip', 'ai_referee', 'https://cdn.example.test/purged.mp4', 'PurgedClip7', 10, 'Purged clip', 'player1')
     returning id`, [M],
  );
  await db.query(`update public.ai_evidence_artifacts set purged_at = now() - interval '1 minute' where id = $1`, [recentClip.id]);

  await db.query(
    `insert into public.dispute_cases (id, h2h_match_id, game_id, player_a, player_b, case_type, status, reason, resolution, resolved_at)
     values ($1, $2, 'g_airef_test', $3, $4, 'score_dispute', 'resolved', 'Profile test dispute', 'award_player_a', now() - interval '1 day')`,
    [CASE, M, A, B],
  );

  // Completed bracket tournament + settlement (for public history + staff audit).
  await db.query(
    `insert into public.tournaments (id, title, game_id, format, entry_fee, capacity, starts_at, status,
       prize_pool_mode, bracket_size, bracket_mode, bracket)
     values ($1, 'Profile Test Bracket', 'g_airef_test', 'single_elimination', 10, 4, now() - interval '3 days',
       'completed', 'dynamic', 4, '1v1', $2::jsonb)`,
    [TDONE, JSON.stringify([
      { id: 'r1m1', playerA: 'ProfileAce', playerB: 'ProfileRival', winner: 'ProfileAce', status: 'completed', playerAScore: 12, playerBScore: 9 },
      { id: 'r1f', playerA: 'ProfileAce', playerB: 'ProfileThird', winner: 'ProfileAce', status: 'completed', playerAScore: 18, playerBScore: 12 },
    ])],
  );
  await db.query(
    `insert into public.match_settlements (scope_key, match_type, tournament_match_id, tournament_id, game_id,
       status, primary_metric, primary_label, secondary_label, tie_breaker_kind, player_1_id, player_2_id,
       ai_1_primary, ai_2_primary, ai_confidence, ai_stats, winner_slot, resolution_rule, finalized_at)
     values ($1, 'TOURNAMENT', 'r1m1', $2, 'g_airef_test', 'COMPLETED', 'kills', 'KILLS', 'DAMAGE',
       'battle_damage', $3, $4, 12, 9, 0.95, $5::jsonb, 'player1', 'TWO_OF_THREE_AI', now() - interval '3 days')`,
    [
      `tour:${TDONE}:r1m1`, TDONE, A, B,
      JSON.stringify({ player1: { secondary_stats: { kills: 12, damage: 2500, assists: 3, contracts: 1, points: 8 } } }),
    ],
  );

  // Live tournament with A locked in (drives gamertag/Twitch lock tests).
  await db.query(
    `insert into public.tournaments (id, title, game_id, format, entry_fee, capacity, starts_at, status,
       prize_pool_mode, bracket_size, bracket_mode, bracket)
     values ($1, 'Profile Lock Bracket', 'g_airef_test', 'single_elimination', 10, 4, now() - interval '1 hour',
       'live', 'dynamic', 4, '1v1', $2::jsonb)`,
    [TLIVE, JSON.stringify([{ id: 'r1m1', playerA: 'ProfileAce', playerB: 'ProfileRival' }])],
  );
  await db.query(
    `insert into public.tournament_entries_base (tournament_id, captain_id, bracket_mode, payment_mode,
       team_entry_fee, captain_paid, status, spot_locked, spot_number)
     values ($1, $2, '1v1', 'captain_covers', 10, true, 'locked', true, 1)`,
    [TLIVE, A],
  );

  // Discipline fixtures for A: AI dispute strike, no-show strike, legacy stream.offline +
  // deleted_vod flags, AI referee vod_disabled signal; device fingerprint; linked device account C.
  await db.query(
    `insert into public.player_dispute_strikes (player_id, dispute_case_id, h2h_match_id, strike_type, points, reason, status, issued_by)
     values ($1, $2, $3, 'false_report', 1, 'False score report in blind submission: submitted value did not match the AI Vision reading (2-of-3 consensus).', 'active', null)`,
    [A, CASE, M],
  );
  await db.query(
    `insert into public.anti_cheat_flags (type, user_id, match_id, detail, source, url)
     values ('stream_offline', $1, $2, 'Twitch stream.offline event mid-match', 'twitch_eventsub', null),
            ('deleted_vod', $1, $2, 'Twitch VOD returned HTTP 404 (deleted)', 'helix_api', null),
            ('new_account', $1, $2, 'Legacy multi-account detection: fresh account flagged during event', 'system', null)`,
    [A, M],
  );
  await db.query(
    `insert into public.anti_cheat_signals (h2h_match_id, player_id, player_slot, signal_type, severity, status, source, detail)
     values ($1, $2, 'player1', 'vod_disabled', 'high', 'open', 'twitch_helix', 'VODs disabled / deleted during match'),
            ($1, $2, 'player1', 'no_show_forfeit', 'medium', 'open', 'system', 'NO_SHOW_FORFEIT: Player 1 did not join the lobby before the no-show deadline')`,
    [M, A],
  );
  await db.query(
    `insert into public.player_compliance_profiles (player_id, device_fingerprint, multi_account_flags)
     values ($1, 'fp-shared-device-7', $2::jsonb), ($3, 'fp-shared-device-7', '[]'::jsonb)
     on conflict (player_id) do update set device_fingerprint = excluded.device_fingerprint, multi_account_flags = excluded.multi_account_flags`,
    [A, JSON.stringify([{ type: 'new_account', note: 'Account created during a live match' }]), C],
  );

  // ---------- 2) Schema / RLS / privacy ----------
  const cols = (await q(`select column_name from information_schema.columns where table_schema='public' and table_name='profiles'`)).map((r) => r.column_name);
  ok('profiles gains in_game_gamertag and gamertag_history', cols.includes('in_game_gamertag') && cols.includes('gamertag_history'));
  for (const table of ['player_discipline_actions', 'player_compliance_profiles']) {
    const r = await q1(`select relrowsecurity from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname=$1`, [table]);
    ok(`${table} exists with RLS enabled`, r?.relrowsecurity === true);
  }

  const playerActionRows = await asUser('authenticated', B, () => q(`select * from public.player_discipline_actions where player_id = $1`, [A]));
  const playerComplianceRows = await asUser('authenticated', B, () => q(`select * from public.player_compliance_profiles where player_id = $1`, [A]));
  const playerAuditRows = await asUser('authenticated', B, () => q(`select * from public.staff_audit_logs`));
  const playerStrikeRows = await asUser('authenticated', B, () => q(`select * from public.player_dispute_strikes where player_id = $1`, [A]));
  ok('players cannot read staff discipline actions, compliance flags, audit logs or dispute strikes (RLS)',
    playerActionRows.length === 0 && playerComplianceRows.length === 0 && playerAuditRows.length === 0 && playerStrikeRows.length === 0,
    JSON.stringify({ action: playerActionRows.length, compliance: playerComplianceRows.length, audit: playerAuditRows.length, strikes: playerStrikeRows.length }));
  await expectError(
    () => asUser('authenticated', A, () => q1(`select public._player_discipline($1)`, [A])),
    /permission denied/i,
    'players cannot execute the internal discipline helper',
  );

  const forfeitStatus = await q1(`select public._display_match_status('completed', 'COMPLETED', 'NO_SHOW_FORFEIT', false, false) as s`);
  ok('no-show forfeit settlement rule displays as FORFEIT in match audit and history', forfeitStatus?.s === 'FORFEIT', JSON.stringify(forfeitStatus));

  // ---------- 3) Public player profile (anon) ----------
  const pub = await asUser('anon', null, async () => {
    const r = await q1(`select public.get_player_profile('ProfileAce') as p`);
    return r.p;
  });
  ok('public profile returns identity, VIP, Twitch and gamertag fields', !!pub
    && pub.username === 'ProfileAce' && pub.in_game_gamertag === 'AceTag#42'
    && pub.twitch_login === 'profileace' && pub.twitch_user_id === '7700001'
    && pub.twitch_connected === true && pub.vip_active === true, JSON.stringify(pub && {
      username: pub.username, tag: pub.in_game_gamertag, twitch: pub.twitch_login, vip: pub.vip_active,
    }));
  ok('public profile returns career stats from settled matches + total earnings',
    num(pub?.wins) === 2 && num(pub?.losses) === 0 && num(pub?.win_rate) === 100
    && num(pub?.win_streak) === 2 && num(pub?.total_earnings) === 45,
    JSON.stringify({ wins: pub?.wins, losses: pub?.losses, rate: pub?.win_rate, streak: pub?.win_streak, earn: pub?.total_earnings }));
  const gameStats = (pub?.per_game_stats || []).find((g) => g.game_id === 'g_airef_test');
  ok('public profile per-game breakdown aggregates Kills, Damage, Assists, Contracts, Points from settled AI stats',
    !!gameStats && num(gameStats.matches) === 2 && num(gameStats.kills) === 42 && num(gameStats.damage) === 8500
    && num(gameStats.assists) === 11 && num(gameStats.contracts) === 3 && num(gameStats.points) === 23,
    JSON.stringify(gameStats));
  const history = pub?.match_history || [];
  const h2h = history.find((m) => m.match_type === 'H2H' && m.match_id === M);
  const tour = history.find((m) => m.match_type === 'TOURNAMENT' && m.tournament_match_id === 'r1m1');
  const bracketNoSettle = history.find((m) => m.id === `${TDONE}:r1f`);
  ok('public profile history lists H2H + bracket matches with opponent, score, AI badge and payout',
    !!h2h && h2h.opponent_username === 'ProfileRival' && num(h2h.score_own) === 30 && num(h2h.score_opponent) === 20
    && h2h.ai_verified === true && h2h.status === 'COMPLETED' && h2h.result === 'WIN' && num(h2h.payout) === 45
    && !!tour && tour.opponent_username === 'ProfileRival' && num(tour.score_own) === 12 && num(tour.score_opponent) === 9
    && tour.ai_verified === true && tour.status === 'COMPLETED',
    JSON.stringify({ h2h: h2h && { opp: h2h.opponent_username, own: h2h.score_own, oppScore: h2h.score_opponent, ai: h2h.ai_verified, payout: h2h.payout }, tour: tour && { opp: tour.opponent_username, ai: tour.ai_verified } }));
  ok('completed bracket row without an AI settlement uses bracket winner + scores (not hardcoded WIN)',
    !!bracketNoSettle && bracketNoSettle.opponent_username === 'ProfileThird' && bracketNoSettle.result === 'WIN'
    && num(bracketNoSettle.score_own) === 18 && num(bracketNoSettle.score_opponent) === 12 && bracketNoSettle.status === 'COMPLETED',
    JSON.stringify(bracketNoSettle));
  const pubC = await asUser('anon', null, async () => (await q1(`select public.get_player_profile('ProfileThird') as p`)).p);
  const cBracket = (pubC?.match_history || []).find((m) => m.id === `${TDONE}:r1f`);
  ok('completed bracket row without settlement records the opponent loss from the bracket winner',
    !!cBracket && cBracket.result === 'LOSS' && num(cBracket.score_own) === 12 && num(cBracket.score_opponent) === 18 && cBracket.status === 'COMPLETED',
    JSON.stringify(cBracket));
  ok('public profile highlight clips stay inside the 7-day retention window and exclude purged/non-clip artifacts',
    Array.isArray(h2h?.clips) && h2h.clips.length === 1 && h2h.clips[0].twitch_clip_id === 'HighlightClip7'
    && h2h.clips[0].playable_url === 'https://cdn.example.test/highlight.mp4' && num(h2h.clips[0].video_seconds) === 10,
    JSON.stringify(h2h?.clips));
  const pubText = JSON.stringify(pub);
  ok('public profile NEVER returns discipline counts, strikes, staff notes, email, wallet, device or OAuth tokens',
    !('discipline' in (pub || {})) && !('wallet' in (pub || {})) && !('email' in (pub || {}))
    && !/ban_risk|AI Auto-Strike|false_report_strikes|player_dispute_strikes|staff_audit|super-secret|device_fingerprint|fp-shared-device-7/i.test(pubText),
    pubText.slice(0, 200));

  // Telemetry fallback when settled AI stats omit a stat key.
  await db.query(
    `insert into public.match_telemetry (h2h_match_id, player_slot, kind, source, recorded_at, payload)
     values ($1, 'player2', 'scoreboard', 'ai_referee', now(), $2::jsonb)`,
    [M, JSON.stringify({ stats: { kills: 20, damage: 4500, assists: 5, contracts: 1, points: 10 } })],
  );
  const pubB = await asUser('anon', null, async () => (await q1(`select public.get_player_profile('ProfileRival') as p`)).p);
  const rivalStats = (pubB?.per_game_stats || []).find((g) => g.game_id === 'g_airef_test');
  // Rival (player2) had no ai_stats for the H2H match, so kills/assists/contracts/points come from
  // match_telemetry (20/5/1/10) and the tournament primary OCR reading (9 kills) adds on top.
  ok('per-game stats fall back to match_telemetry OCR/scoreboard samples when settled stats omit fields',
    !!rivalStats && num(rivalStats.kills) === 29 && num(rivalStats.damage) === 4500 && num(rivalStats.assists) === 5
    && num(rivalStats.contracts) === 1 && num(rivalStats.points) === 10,
    JSON.stringify(rivalStats));

  // ---------- 4) Gamertag manager + active lock ----------
  const tagUpdate = await asUser('authenticated', C, async () =>
    (await q1(`select public.update_my_in_game_gamertag('ThirdNew#1') as r`)).r);
  const historyC = await q1(`select in_game_gamertag, gamertag_history from public.profiles where id = $1`, [C]);
  ok('player can update in_game_gamertag and the old gamertag is retained in history',
    tagUpdate.ok === true && historyC.in_game_gamertag === 'ThirdNew#1'
    && JSON.stringify(historyC.gamertag_history).includes('ThirdTag#7'), JSON.stringify(historyC));
  await expectError(
    () => asUser('authenticated', C, () => q1(`select public.update_my_in_game_gamertag('x')`)),
    /INVALID_GAMERTAG/i,
    'gamertag update rejects invalid tags',
  );
  const lockA = await asUser('authenticated', A, async () => (await q1(`select public.get_my_profile_lock() as r`)).r);
  ok('active live tournament locks BOTH Twitch reconnect and gamertag edits',
    lockA.twitch_locked === true && lockA.gamertag_locked === true && /tournament/i.test(lockA.reason || ''), JSON.stringify(lockA));
  await expectError(
    () => asUser('authenticated', A, () => q1(`select public.update_my_in_game_gamertag('AceLocked#1')`)),
    /GAMERTAG_LOCKED/i,
    'gamertag manager rejects updates while an active tournament is in progress',
  );
  const lockC = await asUser('authenticated', C, async () => (await q1(`select public.get_my_profile_lock() as r`)).r);
  ok('player without an active match/tournament is not locked', lockC.twitch_locked === false && lockC.gamertag_locked === false, JSON.stringify(lockC));

  // ---------- 5) Staff directory search + role gates ----------
  for (const [label, query] of [
    ['username', 'ProfileAce'],
    ['in-game gamertag', 'AceTag#42'],
    ['Twitch username', 'profileace'],
    ['Twitch user ID', '7700001'],
    ['email', 'profileace7@test.dev'],
    ['user ID', A],
  ]) {
    const rows = await asUser('authenticated', SUPPORT, async () =>
      (await q1(`select public.staff_search_players($1, 10) as r`, [query])).r);
    ok(`staff directory search finds the player by ${label}`,
      Array.isArray(rows) && rows.some((p) => p.id === A && p.username === 'ProfileAce')
      && rows.find((p) => p.id === A)?.email === 'pr***@test.dev', JSON.stringify(rows).slice(0, 200));
  }
  await expectError(
    () => asUser('authenticated', B, () => q1(`select public.staff_search_players('ProfileAce', 10)`)),
    /FORBIDDEN|permission denied/i,
    'players cannot call the staff player directory',
  );
  await expectError(
    () => asUser('authenticated', B, () => q1(`select public.staff_get_player_inspector($1)`, [A])),
    /FORBIDDEN|permission denied/i,
    'players cannot open the staff player inspector',
  );

  // ---------- 6) Staff inspector: discipline, compliance, withdrawal parity, match audit, audit log ----------
  const insp = await asUser('authenticated', SUPPORT, async () =>
    (await q1(`select public.staff_get_player_inspector($1) as r`, [A])).r);
  const disc = insp?.discipline || {};
  ok('staff inspector aggregates automated discipline count and Ban Review risk badge',
    num(disc.total_count) === 6 && disc.ban_risk === 'Ban Review Recommended' && disc.ban_risk_level === 'ban_review',
    JSON.stringify({ count: disc.total_count, risk: disc.ban_risk, log: (disc.log || []).map((x) => x.infraction_type) }));
  const logTypes = (disc.log || []).map((x) => x.infraction_type);
  ok('discipline log includes false score submission, no-show forfeit, stream.offline disconnect, Deleted VOD 404 and AI signal',
    logTypes.includes('False score submission') && logTypes.some((t) => /no-show forfeit/i.test(t))
    && logTypes.some((t) => /stream offline disconnect/i.test(t))
    && logTypes.some((t) => /Deleted VOD \(404\)/i.test(t))
    && (disc.log || []).some((x) => x.category === 'strike' && x.issued_by === 'AI Auto-Strike' && x.case_id === CASE)
    && (disc.log || []).some((x) => x.category === 'flag' && x.issued_by === 'AI Auto-Flag'),
    JSON.stringify(disc.log));
  ok('staff inspector shows Twitch, gamertag history, VIP, email, device fingerprint and multi-account flags',
    insp.profile.email === 'profileace7@test.dev' && insp.profile.twitch_login === 'profileace'
    && insp.profile.twitch_user_id === '7700001' && Array.isArray(insp.profile.twitch_scopes)
    && insp.profile.twitch_scopes.includes('clips:edit') && insp.profile.twitch_scopes.includes('channel:manage:broadcast')
    && insp.profile.vip_active === true && insp.profile.vip_plan === 'VIP Gold'
    && JSON.stringify(insp.profile).includes('AceTag#42') && insp.profile.device_fingerprint === 'fp-shared-device-7'
    && Array.isArray(insp.profile.multi_account_flags) && insp.profile.multi_account_flags.length === 2
    && insp.profile.multi_account_flags.some((f) => f.source === 'system' && String(f.note || '').includes('Legacy multi-account detection'))
    && (insp.profile.linked_accounts_on_device || []).some((x) => x.player_id === C),
    JSON.stringify({ email: insp.profile?.email, scopes: insp.profile?.twitch_scopes, fp: insp.profile?.device_fingerprint, linked: insp.profile?.linked_accounts_on_device }));
  ok('staff inspector returns win/loss ledger totals, pending escrow and available withdrawable balance',
    num(insp.totals?.total_wagered) === 25 && num(insp.totals?.total_won) === 45 && num(insp.totals?.total_lost) === 25
    && num(insp.totals?.pending_escrow) === 25 && num(insp.totals?.available_withdrawable) === 120
    && num(insp.profile?.wins) === 2 && num(insp.profile?.losses) === 0 && num(insp.profile?.win_streak) === 2,
    JSON.stringify(insp.totals));

  const playerQuote = await asUser('authenticated', A, async () => {
    const r = await q1(`select public.quote_withdrawal(120) as q`);
    return r.q;
  });
  const compareKeys = [
    'amount', 'legal_name', 'fee', 'net', 'min_withdrawal', 'extra_withdrawal_fee',
    'free_monthly_withdrawals', 'allowance', 'free_remaining', 'used_this_month',
    'available_balance', 'play_credits_balance', 'is_vip', 'tax_year', 'w9_threshold',
    'net_winnings', 'affiliate_commissions', 'w9_on_file', 'w9_required',
  ];
  const mismatches = compareKeys.filter((k) => JSON.stringify(playerQuote?.[k]) !== JSON.stringify(insp.withdrawal?.[k]));
  ok('staff withdrawal eligibility breakdown matches quote_withdrawal exactly (math untouched)',
    mismatches.length === 0 && insp.withdrawal?.eligible_for_request === true
    && num(insp.withdrawal?.available_balance) === 120 && num(insp.withdrawal?.play_credits_balance) === 10,
    `mismatches=${mismatches.join(',')} player=${JSON.stringify(playerQuote)} staff=${JSON.stringify(insp.withdrawal)}`);
  ok('staff withdrawal breakdown also reports the read-only geo/state gate from request_withdrawal',
    insp.withdrawal?.geo_eligible === false && /GEO_CHECK_REQUIRED/.test(insp.withdrawal?.geo_block_reason || '')
    && playerQuote && !('geo_eligible' in playerQuote),
    JSON.stringify({ geo: insp.withdrawal?.geo_eligible, block: insp.withdrawal?.geo_block_reason }));

  const auditH2H = (insp.match_audit || []).find((m) => m.match_type === 'H2H' && m.match_id === M);
  const auditTour = (insp.match_audit || []).find((m) => m.match_type === 'TOURNAMENT' && m.tournament_id === TDONE && m.tournament_match_id === 'r1m1');
  ok('staff match audit trail includes blind submissions vs AI OCR readings, payout/entry ledger and linked dispute cases',
    !!auditH2H && auditH2H.status === 'COMPLETED' && auditH2H.ai_verified === true
    && num(auditH2H.ai_readings?.player1_primary) === 30 && num(auditH2H.ai_readings?.player2_primary) === 20
    && (auditH2H.blind_submissions || []).length === 2
    && (auditH2H.blind_submissions || []).some((b) => b.player_slot === 'player1' && num(b.claim_1) === 30 && num(b.claim_2) === 20)
    && (auditH2H.ledger_entries || []).some((l) => l.type === 'entry_lock' && num(l.amount) === -25)
    && (auditH2H.ledger_entries || []).some((l) => l.type === 'prize_payout' && num(l.amount) === 45)
    && (auditH2H.dispute_cases || []).some((c) => c.id === CASE && c.source === 'ai_dispute')
    && !!auditTour && auditTour.status === 'COMPLETED' && auditTour.ai_verified === true
    && num(auditTour.ai_readings?.player1_primary) === 12,
    JSON.stringify({ h2h: auditH2H && { status: auditH2H.status, ai: auditH2H.ai_verified, blinds: auditH2H.blind_submissions?.length, ledger: auditH2H.ledger_entries?.length, cases: auditH2H.dispute_cases?.length }, tour: auditTour && { status: auditTour.status } }));
  const liveAudit = (insp.match_audit || []).some((m) => m.tournament_id === TLIVE && m.tournament_match_id === 'r1m1' && m.match_id === 'r1m1');
  ok('staff match audit includes unsettled live bracket match rows for the player', liveAudit);
  const auditNoSettle = (insp.match_audit || []).find((m) => m.id === `${TDONE}:r1f`);
  ok('staff match audit unsettled completed bracket row shows WIN + score from bracket winner',
    !!auditNoSettle && auditNoSettle.status === 'COMPLETED' && auditNoSettle.result === 'WIN'
    && num(auditNoSettle.score_own) === 18 && num(auditNoSettle.score_opponent) === 12,
    JSON.stringify(auditNoSettle));

  const viewAudit = await q1(
    `select actor_name, actor_role::text as role, action_type, target_table, target_id
     from public.staff_audit_logs where action_type = 'PLAYER_INSPECTOR_VIEWED' and target_id = $1
     order by id desc limit 1`, [A],
  );
  ok('opening the sensitive player inspector writes a staff_audit_logs row',
    viewAudit?.action_type === 'PLAYER_INSPECTOR_VIEWED' && viewAudit.target_table === 'profiles'
    && viewAudit.role === 'support' && viewAudit.actor_name === 'helper', JSON.stringify(viewAudit));

  // ---------- 7) Manual warning / strike + suspend / ban gates + audit log ----------
  const warning = await asUser('authenticated', SUPPORT, async () =>
    (await q1(`select public.staff_issue_player_discipline($1, 'warning', 'Stream quality warning', 'Check OBS bitrate before next match') as r`, [A])).r);
  ok('Support can issue a manual warning; discipline count increments and action is audit-logged',
    warning.ok === true && num(warning.discipline?.total_count) === 7 && warning.action === 'warning'
    && !!warning.audit_log_id,
    JSON.stringify(warning));
  const manualAudit = await q1(`select actor_role::text as role, action_type, reason from public.staff_audit_logs where id = $1`, [warning.audit_log_id]);
  ok('manual warning audit row records actor role, reason and discipline action', manualAudit?.action_type === 'PLAYER_DISCIPLINE_ISSUED' && manualAudit.role === 'support' && manualAudit.reason === 'Stream quality warning', JSON.stringify(manualAudit));

  const hrStrike = await asUser('authenticated', HR, async () =>
    (await q1(`select public.staff_issue_player_discipline($1, 'strike', 'Manual compliance strike', 'Repeated missing VOD', $2) as r`, [A, M])).r);
  ok('HR can issue a manual strike linked to a match', hrStrike.ok === true && num(hrStrike.discipline?.total_count) === 8 && hrStrike.account_status === 'active');
  await expectError(
    () => asUser('authenticated', B, () => q1(`select public.staff_issue_player_discipline($1, 'warning', 'Nope', null)`, [A])),
    /FORBIDDEN|permission denied/i,
    'players cannot issue discipline actions',
  );
  await expectError(
    () => asUser('authenticated', SUPPORT, () => q1(`select public.staff_issue_player_discipline($1, 'suspend', 'Not allowed', null, null, null, null, 3)`, [A])),
    /FORBIDDEN/i,
    'Support cannot suspend an account',
  );
  const suspended = await asUser('authenticated', MANAGER, async () =>
    (await q1(`select public.staff_issue_player_discipline($1, 'suspend', 'Pattern of stream disconnects', null, null, null, null, 3) as r`, [A])).r);
  const profSusp = await q1(`select account_status, suspended_until, banned_at from public.profiles where id = $1`, [A]);
  ok('Manager suspension updates account status and writes Audit Log + discipline log',
    suspended.ok === true && suspended.account_status === 'suspended' && profSusp.account_status === 'suspended'
    && !!profSusp.suspended_until && num(suspended.discipline?.total_count) === 9,
    JSON.stringify({ suspended, profSusp }));

  const banned = await asUser('authenticated', MANAGER, async () =>
    (await q1(`select public.staff_issue_player_discipline($1, 'ban', 'Ban review confirmed by Manager', 'Final manual decision') as r`, [A])).r);
  const profBan = await q1(`select account_status, banned_at, suspended_until from public.profiles where id = $1`, [A]);
  ok('Manager ban sets banned status + banned_at and clears suspension', banned.ok === true && profBan.account_status === 'banned' && !!profBan.banned_at && profBan.suspended_until === null);
  const reinstated = await asUser('authenticated', MANAGER, async () =>
    (await q1(`select public.staff_issue_player_discipline($1, 'reinstate', 'Reinstated after manual review', 'Appeal accepted') as r`, [A])).r);
  const profBack = await q1(`select account_status, suspended_until, banned_at from public.profiles where id = $1`, [A]);
  const logAfter = (reinstated.discipline?.log || []);
  ok('Reinstatement restores active status, is listed in the chronological log and does not increment the infraction count',
    reinstated.ok === true && profBack.account_status === 'active' && profBack.banned_at === null
    && num(reinstated.discipline?.total_count) === 10
    && logAfter.some((x) => x.infraction_type === 'Account reinstated' && x.counts_toward_total === false),
    JSON.stringify({ back: profBack, count: reinstated.discipline?.total_count }));
  await expectError(
    () => asUser('authenticated', MANAGER, () => q1(`select public.staff_issue_player_discipline($1, 'warning', 'x', null)`, [A])),
    /REASON_REQUIRED/i,
    'discipline actions require a reason',
  );

  const actions = await q(`select action_type, issued_by_name from public.player_discipline_actions where player_id = $1 order by created_at`, [A]);
  ok('manual discipline table contains warning, strike, suspend, ban and reinstate rows with issuing staff names',
    actions.length === 5 && actions.some((a) => a.action_type === 'warning' && a.issued_by_name === 'helper')
    && actions.some((a) => a.action_type === 'strike') && actions.some((a) => a.action_type === 'suspend')
    && actions.some((a) => a.action_type === 'ban') && actions.some((a) => a.action_type === 'reinstate'),
    JSON.stringify(actions));
  const statusAudits = await q1(
    `select count(*)::int as n from public.staff_audit_logs
     where action_type = 'PLAYER_ACCOUNT_STATUS_UPDATED' and target_table = 'player_discipline_actions'
       and actor_role = 'manager' and summary ilike '%ProfileAce%'`,
  );
  ok('suspend, ban and reinstate each write a PLAYER_ACCOUNT_STATUS_UPDATED Audit Log row', num(statusAudits?.n) === 3, JSON.stringify(statusAudits));

  // Public view still exposes zero discipline after manual actions.
  const pubAfter = await asUser('anon', null, async () => (await q1(`select public.get_player_profile('ProfileAce') as p`)).p);
  ok('public profile remains free of discipline data after manual strikes and reinstatement',
    !/discipline|ban_risk|Manual staff|Pattern of stream|AI Auto-Strike|false_report_strikes/i.test(JSON.stringify(pubAfter)));
}
