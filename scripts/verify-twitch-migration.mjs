// Twitch migration verification on a real PostgreSQL engine (PGlite = PostgreSQL
// compiled to WebAssembly). Boots an empty database with minimal Supabase platform
// shims (roles, auth.uid(), storage, realtime publication), applies every file in
// supabase/migrations in order, then checks schema, privileges, RLS, triggers, RPC
// guards and dispute resolution for 20261224000002_twitch_oauth_tracking.sql.
//
// Usage:
//   npm i --no-save @electric-sql/pglite
//   node scripts/verify-twitch-migration.mjs
// Or point PGLITE_DIST at an existing install's dist directory.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIGRATIONS_DIR = fileURLToPath(new URL('../supabase/migrations/', import.meta.url));

async function loadPglite() {
  const dist = process.env.PGLITE_DIST;
  try {
    if (dist) {
      const { PGlite } = await import(pathToFileURL(join(dist, 'index.js')).href);
      const { pgcrypto } = await import(pathToFileURL(join(dist, 'contrib/pgcrypto.js')).href);
      return { PGlite, pgcrypto };
    }
    const { PGlite } = await import('@electric-sql/pglite');
    const { pgcrypto } = await import('@electric-sql/pglite/contrib/pgcrypto');
    return { PGlite, pgcrypto };
  } catch (error) {
    console.error('PGlite is not installed. Run: npm i --no-save @electric-sql/pglite');
    throw error;
  }
}

async function boot() {
  const { PGlite, pgcrypto } = await loadPglite();
  const db = new PGlite({ extensions: { pgcrypto } });
  await db.waitReady;
  // --- Minimal Supabase platform shims (roles, auth, storage, realtime publication) ---
  await db.exec(`
    create role anon nologin noinherit;
    create role authenticated nologin noinherit;
    create role service_role nologin noinherit bypassrls;

    create schema if not exists auth;
    create table auth.users (
      id uuid primary key default gen_random_uuid(),
      email text,
      raw_user_meta_data jsonb default '{}'::jsonb,
      created_at timestamptz default now()
    );
    create or replace function auth.uid() returns uuid language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.sub', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
      )::uuid
    $$;
    create or replace function auth.role() returns text language sql stable as $$
      select coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
      )::text
    $$;
    create or replace function auth.jwt() returns jsonb language sql stable as $$
      select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
    $$;

    create schema if not exists storage;
    create table storage.buckets (
      id text primary key, name text not null, public boolean default false, created_at timestamptz default now()
    );
    create table storage.objects (
      id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid, created_at timestamptz default now()
    );
    alter table storage.objects enable row level security;

    create publication supabase_realtime;

    grant usage on schema public to anon, authenticated, service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
    alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
  `);
  return db;
}

async function applyMigrations(db) {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    try {
      await db.exec(sql);
    } catch (error) {
      console.error(`MIGRATION FAILED: ${file}`);
      console.error(error.message);
      throw error;
    }
  }
  return files;
}

// engine (PGlite / PostgreSQL compiled to WASM) and checks the Twitch migration.

const results = [];
let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) results.push(`PASS ${name}`);
  else {
    failed += 1;
    results.push(`FAIL ${name}${detail ? ' :: ' + detail : ''}`);
  }
}
async function expectError(fn, pattern, label) {
  let err = null;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  ok(label, !!err && pattern.test(err.message || ''), err ? `unexpected error: ${err.message}` : 'no error raised');
  return err;
}

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const OWNER = '44444444-4444-4444-8444-444444444444';
const SUPPORT = '55555555-5555-4555-8555-555555555555';
const HR = '66666666-6666-4666-8666-666666666666';
const M1 = 'aaaaaaa1-0000-4000-8000-000000000001';
const M2 = 'aaaaaaa2-0000-4000-8000-000000000002';
const M3 = 'aaaaaaa3-0000-4000-8000-000000000003';
const M4 = 'aaaaaaa4-0000-4000-8000-000000000004';
const M5 = 'aaaaaaa5-0000-4000-8000-000000000005';

const db = await boot();
let gameId;
try {
  await applyMigrations(db);

  async function asUser(role, uid, fn) {
    await db.exec(`set role ${role};`);
    try {
      await db.query(
        `select set_config('request.jwt.claim.sub', $1, false),
                set_config('request.jwt.claim.role', $2, false),
                set_config('request.jwt.claims', $3, false)`,
        [
          uid ?? '',
          uid ? 'authenticated' : role,
          JSON.stringify(uid ? { sub: uid, role: 'authenticated' } : { role: 'anon' }),
        ],
      );
      return await fn();
    } finally {
      await db.exec('reset role;');
      await db.query(
        `select set_config('request.jwt.claim.sub', '', false),
                set_config('request.jwt.claim.role', '', false),
                set_config('request.jwt.claims', '', false)`,
      );
    }
  }

  // ---------- A. Structure ----------
  const profileCols = (
    await db.query(`select column_name from information_schema.columns where table_schema='public' and table_name='profiles'`)
  ).rows.map((r) => r.column_name);
  for (const c of ['twitch_user_id', 'twitch_username', 'twitch_avatar_url', 'twitch_broadcaster_type', 'twitch_account_created_at']) {
    ok(`profiles.${c} exists`, profileCols.includes(c));
  }
  const matchCols = (
    await db.query(`select column_name from information_schema.columns where table_schema='public' and table_name='matches'`)
  ).rows.map((r) => r.column_name);
  const expectedSides = [
    'stream_id', 'stream_started_at', 'game_name', 'stream_title', 'vod_url', 'vod_start_timestamp',
    'vod_end_timestamp', 'vod_duration', 'has_muted_audio', 'eventsub_id', 'disconnected_at',
  ];
  const wanted = ['match_started_at', 'match_ended_at', 'dispute_status', 'dispute_reason', 'admin_notes', 'p1_twitch_user_id', 'p2_twitch_user_id'];
  for (const s of ['p1', 'p2']) for (const c of expectedSides) wanted.push(`${s}_${c}`);
  for (const c of wanted) ok(`matches.${c} exists`, matchCols.includes(c));

  const idx = await db.query(`select indexdef from pg_indexes where schemaname='public' and indexname='profiles_twitch_user_id_key'`);
  ok(
    'unique partial index profiles_twitch_user_id_key',
    idx.rows.length === 1 && /UNIQUE/i.test(idx.rows[0].indexdef) && /WHERE/i.test(idx.rows[0].indexdef),
    JSON.stringify(idx.rows),
  );

  const priv = async (role, table, col) =>
    (await db.query(`select has_column_privilege($1, $2, $3, 'UPDATE') as p`, [role, `public.${table}`, col])).rows[0].p;
  for (const col of ['twitch_user_id', 'twitch_username', 'twitch_avatar_url', 'twitch_broadcaster_type', 'twitch_account_created_at', 'twitch_created_at', 'linked_gamertags']) {
    ok(`authenticated cannot UPDATE profiles.${col}`, (await priv('authenticated', 'profiles', col)) === false);
    ok(`anon cannot UPDATE profiles.${col}`, (await priv('anon', 'profiles', col)) === false);
  }
  ok('authenticated can still UPDATE profiles.username', (await priv('authenticated', 'profiles', 'username')) === true);

  const appCols = (
    await db.query(`select column_name from information_schema.columns where table_schema='public' and table_name='app_matches'`)
  ).rows.map((r) => r.column_name);
  for (const c of [
    'match_started_at', 'match_ended_at', 'dispute_status',
    'p1_stream_id', 'p1_stream_started_at', 'p1_game_name', 'p1_stream_title', 'p1_disconnected_at',
    'p2_stream_id', 'p2_stream_started_at', 'p2_game_name', 'p2_stream_title', 'p2_disconnected_at',
    'p1_twitch_username', 'p2_twitch_username', 'p1_twitch_verified', 'p2_twitch_verified',
  ]) {
    ok(`app_matches.${c} exists`, appCols.includes(c));
  }
  for (const c of ['p1_vod_url', 'p2_vod_url', 'p1_eventsub_id', 'p2_eventsub_id', 'admin_notes', 'dispute_reason', 'p1_twitch_user_id', 'p2_twitch_user_id']) {
    ok(`app_matches does NOT expose ${c}`, !appCols.includes(c));
  }
  const reviewCols = (
    await db.query(`select column_name from information_schema.columns where table_schema='public' and table_name='match_twitch_review'`)
  ).rows.map((r) => r.column_name);
  for (const c of [
    'p1_vod_url', 'p1_vod_start_timestamp', 'p1_vod_end_timestamp', 'p1_vod_duration', 'p1_has_muted_audio',
    'p1_eventsub_id', 'p1_disconnected_at', 'admin_notes', 'dispute_id', 'dispute_state', 'dispute_resolution',
    'dispute_resolution_note', 'dispute_opened_at', 'p1_twitch_broadcaster_type', 'p2_twitch_broadcaster_type',
    'p1_twitch_account_created_at', 'p2_twitch_account_created_at', 'player1_gamertags', 'player2_gamertags',
  ]) {
    ok(`match_twitch_review.${c} exists`, reviewCols.includes(c));
  }

  // ---------- B. Seed users/profiles ----------
  for (const [uid, email] of [[P1, 'alpha@test.dev'], [P2, 'bravo@test.dev'], [P3, 'bystander@test.dev'], [OWNER, 'boss@test.dev'], [SUPPORT, 'helper@test.dev'], [HR, 'hr@test.dev']]) {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [uid, email]);
  }
  await db.exec(`update public.profiles set role='owner', staff_status='active' where id='${OWNER}';
    update public.profiles set role='support', staff_status='active' where id='${SUPPORT}';
    update public.profiles set role='hr', staff_status='active' where id='${HR}';
    update public.profiles set display_name='Alpha' where id='${P1}';`);
  const profCount = (await db.query(`select count(*)::int as n from public.profiles`)).rows[0].n;
  ok('auth.users trigger creates profiles + wallets', profCount === 6);
  await db.exec(`
    update public.profiles set twitch_user_id='1001', twitch_username='alpha', twitch_created_at='2019-03-14T10:00:00Z',
      twitch_broadcaster_type='affiliate', twitch_account_created_at='2019-03-14T10:00:00Z' where id='${P1}';
    update public.profiles set twitch_user_id='1002', twitch_username='bravo', twitch_created_at='2021-07-02T18:30:00Z',
      twitch_broadcaster_type='partner', twitch_account_created_at='2021-07-02T18:30:00Z' where id='${P2}';
  `);
  await expectError(() => db.exec(`update public.profiles set twitch_user_id='1001' where id='${P2}'`), /duplicate key|unique/i, 'duplicate twitch_user_id rejected by unique index');
  await expectError(() => db.exec(`update public.profiles set twitch_user_id='abc' where id='${P3}'`), /profiles_twitch_user_id_format|check constraint/i, 'non-numeric twitch_user_id rejected');
  await expectError(() => db.exec(`update public.profiles set twitch_broadcaster_type='staff' where id='${P3}'`), /profiles_twitch_broadcaster_type_check|check constraint/i, 'invalid broadcaster_type rejected');

  // Real authenticated role must not be able to spoof Twitch columns.
  await asUser('authenticated', P1, async () => {
    await expectError(() => db.query(`update public.profiles set twitch_user_id='9999' where id='${P1}'`), /permission denied/i, 'player cannot spoof twitch_user_id');
    await expectError(() => db.query(`update public.profiles set twitch_username='spoof' where id='${P1}'`), /permission denied/i, 'player cannot spoof twitch_username');
    await expectError(() => db.query(`update public.profiles set twitch_avatar_url='x' where id='${P1}'`), /permission denied/i, 'player cannot spoof twitch_avatar_url');
    const upd = await db.query(`update public.profiles set username = 'alpha2' where id='${P1}' returning username`);
    ok('player can still edit own username', upd.rows[0]?.username === 'alpha2');
    await db.query(`update public.profiles set username = 'alpha' where id='${P1}'`);
  });
  // service_role bypasses RLS and can write Twitch fields
  await asUser('service_role', null, async () => {
    const upd = await db.query(`update public.profiles set twitch_avatar_url='https://example.test/a.png' where id='${P1}' returning twitch_avatar_url`);
    ok('service_role can write twitch_avatar_url', upd.rows[0]?.twitch_avatar_url === 'https://example.test/a.png');
  });

  gameId = (await db.query(`select id from public.games_config order by id limit 1`)).rows[0]?.id;
  if (!gameId) {
    gameId = 'test-game';
    await db.query(`insert into public.games_config (id, name, icon, accent) values ($1, 'Test Game', '🎮', '#00f0ff')`, [gameId]);
  }
  const rulesRow = (await db.query(`select count(*)::int as n from public.match_rules_settings`)).rows[0].n;
  ok('match_rules_settings has a default row', rulesRow > 0, String(rulesRow));

  const insertMatch = async (id) => {
    await db.query(
      `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b) values ($1, $2, 'Test Format', 'locked', 25, $3, $4)`,
      [id, gameId, P1, P2],
    );
  };
  for (const id of [M1, M2, M3, M4, M5]) await insertMatch(id);
  const m1Row = (await db.query(`select id, status, dispute_status, match_ended_at, match_started_at from public.matches where id=$1`, [M1])).rows[0];
  ok('match seed created', !!m1Row && m1Row.dispute_status === 'none', JSON.stringify(m1Row));
  await expectError(() => db.exec(`update public.matches set dispute_status='bogus' where id='${M4}'`), /matches_dispute_status_check|check constraint/i, 'invalid matches.dispute_status rejected');

  // ---------- C. Views / RLS ----------
  await db.exec(`update public.matches set p1_stream_id='s-alpha-1', p2_stream_id='s-bravo-1', p1_game_name='Test Game', p2_game_name='Test Game' where id='${M1}'`);
  const reviewCount = async (uid) =>
    asUser('authenticated', uid, async () =>
      (await db.query(`select count(*)::int as n from public.match_twitch_review`)).rows[0].n);
  ok('match_twitch_review hidden from player', (await reviewCount(P1)) === 0);
  ok('match_twitch_review hidden from bystander', (await reviewCount(P3)) === 0);
  ok('match_twitch_review hidden from HR (no disputes.view)', (await reviewCount(HR)) === 0);
  ok('match_twitch_review visible to support', (await reviewCount(SUPPORT)) === 1);
  ok('match_twitch_review visible to owner', (await reviewCount(OWNER)) === 1);
  await asUser('authenticated', SUPPORT, async () => {
    const r = (await db.query(`select * from public.match_twitch_review where id=$1`, [M1])).rows[0];
    ok(
      'review view exposes Twitch + stream facts',
      r?.p1_twitch_username === 'alpha' && r?.p1_twitch_user_id === '1001' && r?.p1_twitch_broadcaster_type === 'affiliate' &&
        r?.p2_twitch_broadcaster_type === 'partner' && r?.p1_stream_id === 's-alpha-1' && r?.player1_username === 'alpha',
      JSON.stringify(r).slice(0, 300),
    );
  });
  await asUser('authenticated', P3, async () => {
    const r = (await db.query(`select * from public.app_matches where id=$1`, [M1])).rows[0];
    ok(
      'app_matches readable by authenticated and shows verified flags',
      r?.p1_twitch_verified === true && r?.p2_twitch_verified === true && r?.p1_stream_id === 's-alpha-1',
      JSON.stringify(r).slice(0, 300),
    );
  });
  await asUser('anon', null, async () => {
    const r = (await db.query(`select * from public.app_matches where id=$1`, [M1])).rows[0];
    ok('app_matches readable by anon without admin fields', !!r && !('admin_notes' in r) && !('p1_vod_url' in r));
  });

  // ---------- D. Triggers ----------
  await db.query(`update public.matches set status='completed' where id=$1`, [M1]);
  const ended = (await db.query(`select match_ended_at from public.matches where id=$1`, [M1])).rows[0].match_ended_at;
  ok('trigger sets match_ended_at when completed', ended !== null);

  await db.query(`update public.matches set status='disputed', dispute_status='flagged_disconnect', dispute_reason='P1 stream offline' where id=$1`, [M1]);
  const disp = (
    await db.query(
      `insert into public.disputes (match_id, game_id, format_name, entry_fee, pot, player_a, player_b, status, reason, flagged_signals)
       values ($1,$2,'Test Format',25,50,$3,$4,'open','stream offline','{stream_offline}') returning id`,
      [M1, gameId, P1, P2],
    )
  ).rows[0].id;
  await db.query(`update public.disputes set status='resolved', resolution='award_a', resolution_note='VOD shows P1 win', resolved_at=now() where id=$1`, [disp]);
  const afterResolve = (await db.query(`select dispute_status, admin_notes, match_ended_at from public.matches where id=$1`, [M1])).rows[0];
  ok(
    'resolved dispute syncs matches.dispute_status + admin_notes',
    afterResolve.dispute_status === 'resolved' && /Dispute resolved: VOD shows P1 win/.test(afterResolve.admin_notes || ''),
    JSON.stringify(afterResolve),
  );
  ok('match_ended_at kept from completion', String(afterResolve.match_ended_at).slice(0, 10) === String(ended).slice(0, 10));

  await db.query(`update public.matches set status='disputed' where id=$1`, [M4]);
  const autoOpen = (await db.query(`select dispute_status from public.matches where id=$1`, [M4])).rows[0].dispute_status;
  ok('disputed match with none -> dispute_status open', autoOpen === 'open', autoOpen);

  await db.query(
    `update public.matches set status='live', match_started_at=now(), p1_twitch_user_id='1001', p2_twitch_user_id='1002',
       p1_stream_id='s1', p2_stream_id='s2', p1_disconnected_at=now() - interval '2 minutes',
       dispute_status='flagged_disconnect', dispute_reason=E'Player 1 went offline\\nPlayer 2 went offline' where id=$1`,
    [M5],
  );
  const both = (await db.query(`select dispute_status, status from public.matches where id=$1`, [M5])).rows[0];
  ok('second disconnect update keeps flagged_disconnect', both.dispute_status === 'flagged_disconnect' && both.status === 'live', JSON.stringify(both));

  // ---------- E. RPC guards ----------
  await asUser('authenticated', P1, async () => {
    await expectError(() => db.query(`select public.start_h2h_match($1)`, [M2]), /LIVE_CHECK_REQUIRED/, 'start_h2h_match blocked on locked match');
    await expectError(() => db.query(`select public.submit_match_score($1, 5, 3)`, [M2]), /LIVE_CHECK_REQUIRED/, 'submit_match_score blocked on locked match');
  });
  await db.query(`update public.matches set status='ready_check' where id=$1`, [M2]);
  await asUser('authenticated', P1, async () => {
    await expectError(() => db.query(`select public.start_h2h_match($1)`, [M2]), /LIVE_CHECK_REQUIRED/, 'start_h2h_match blocked on ready_check match');
    await expectError(() => db.query(`select public.submit_match_score($1, 5, 3)`, [M2]), /LIVE_CHECK_REQUIRED/, 'submit_match_score blocked on ready_check match');
  });
  await db.query(
    `update public.matches set status='live', match_started_at=now(), p1_stream_id='s1', p2_stream_id='s2',
       p1_twitch_user_id='1001', p2_twitch_user_id='1002', p1_stream_started_at=now(), p2_stream_started_at=now(),
       p1_eventsub_id='sub-1', p2_eventsub_id='sub-2' where id=$1`,
    [M2],
  );
  await asUser('authenticated', P1, async () => {
    const started = await db.query(`select public.start_h2h_match($1) as r`, [M2]);
    ok('start_h2h_match returns live when already live', started.rows[0]?.r?.status === 'live');
    const sub = await db.query(`select public.submit_match_score($1, 5, 3) as r`, [M2]);
    ok(
      'submit_match_score works on live match',
      sub.rows[0]?.r?.status === 'score_reported' && sub.rows[0]?.r?.player1_score === 5 && sub.rows[0]?.r?.player2_score === 3,
      JSON.stringify(sub.rows[0]),
    );
  });
  await asUser('authenticated', P1, async () => {
    await expectError(() => db.query(`select public.confirm_match_score($1)`, [M2]), /CANNOT_CONFIRM_OWN_SCORE/, 'reporter cannot confirm own score');
  });
  await db.query(`update public.matches set dispute_status='flagged_disconnect' where id=$1`, [M2]);
  await asUser('authenticated', P2, async () => {
    await expectError(() => db.query(`select public.confirm_match_score($1)`, [M2]), /PAYOUT_FROZEN/, 'confirm_match_score frozen for flagged_disconnect');
  });
  await db.query(`update public.matches set dispute_status='open' where id=$1`, [M2]);
  await asUser('authenticated', P2, async () => {
    await expectError(() => db.query(`select public.confirm_match_score($1)`, [M2]), /PAYOUT_FROZEN/, 'confirm_match_score frozen for open dispute');
  });
  await db.query(`update public.matches set dispute_status='none' where id=$1`, [M2]);
  const confirmRes = await asUser('authenticated', P2, async () => {
    try {
      return await db.query(`select public.confirm_match_score($1) as r`, [M2]);
    } catch (e) {
      return { error: e.message };
    }
  });
  const m2After = (await db.query(`select status, winner_id, match_ended_at, completed_at from public.matches where id=$1`, [M2])).rows[0];
  ok(
    'confirm_match_score settles normally when no flag',
    m2After.status === 'completed' && m2After.winner_id === P1 && m2After.match_ended_at !== null,
    JSON.stringify({ err: confirmRes.error, m2After }),
  );
  const payout = (
    await db.query(`select amount, type from public.ledger_transactions where type='prize_payout' and reference=$1 and user_id=$2`, [`h2h-payout:${M2}`, P1])
  ).rows[0];
  ok('winner received prize ledger row (prize pool 50 - 10% fee = 45)', !!payout && Number(payout.amount) === 45, JSON.stringify(payout));
  const wallet = (await db.query(`select available_balance from public.wallets where user_id=$1`, [P1])).rows[0];
  ok('winner wallet credited 45', Number(wallet?.available_balance) === 45, JSON.stringify(wallet));

  // dispute_match keeps flagged_disconnect and opens a cases row
  await db.query(
    `update public.matches set status='live', match_started_at=now(), dispute_status='flagged_disconnect',
       dispute_reason='P1 stream offline', match_ended_at=null where id=$1`,
    [M3],
  );
  await asUser('authenticated', P1, async () => {
    const res = await db.query(`select public.dispute_match($1, 'Stream dropped, please review') as r`, [M3]);
    ok('dispute_match returns disputed', res.rows[0]?.r?.status === 'disputed');
  });
  const m3 = (await db.query(`select status, dispute_status, disputed_at from public.matches where id=$1`, [M3])).rows[0];
  ok(
    'dispute_match keeps flagged_disconnect',
    m3.status === 'disputed' && m3.dispute_status === 'flagged_disconnect' && m3.disputed_at !== null,
    JSON.stringify(m3),
  );
  const m3Dispute = (await db.query(`select id, status, reason from public.disputes where match_id=$1 order by created_at desc limit 1`, [M3])).rows[0];
  ok('dispute_match opens disputes row', m3Dispute?.status === 'open' && m3Dispute?.reason === 'Stream dropped, please review', JSON.stringify(m3Dispute));
  const resolveRes = await asUser('authenticated', SUPPORT, async () => {
    try {
      return await db.query(`select public.resolve_dispute($1, 'award_a', 'VOD confirms P1 win') as r`, [m3Dispute.id]);
    } catch (e) {
      return { error: e.message };
    }
  });
  const m3After = (await db.query(`select status, dispute_status, admin_notes, match_ended_at, winner_id from public.matches where id=$1`, [M3])).rows[0];
  const dispAfter = (await db.query(`select status, resolution from public.disputes where id=$1`, [m3Dispute.id])).rows[0];
  ok(
    'support resolves flagged dispute -> match resolved + admin_notes + ended',
    !resolveRes.error && dispAfter.status === 'resolved' && m3After.dispute_status === 'resolved' &&
      /Dispute resolved: VOD confirms P1 win/.test(m3After.admin_notes || '') && m3After.match_ended_at !== null && m3After.status === 'completed',
    JSON.stringify({ err: resolveRes.error, m3After, dispAfter }),
  );

  // void path
  const disp5 = (
    await db.query(
      `insert into public.disputes (match_id, game_id, format_name, entry_fee, pot, player_a, player_b, status, reason)
       values ($1,$2,'Test Format',25,50,$3,$4,'escalated','review') returning id`,
      [M5, gameId, P1, P2],
    )
  ).rows[0].id;
  await db.query(`update public.matches set status='disputed', match_ended_at=null where id=$1`, [M5]);
  const voidRes = await asUser('authenticated', OWNER, async () => {
    try {
      return await db.query(`select public.resolve_dispute($1, 'void_refund', 'No clear winner') as r`, [disp5]);
    } catch (e) {
      return { error: e.message };
    }
  });
  const m5After = (await db.query(`select status, dispute_status, admin_notes, match_ended_at from public.matches where id=$1`, [M5])).rows[0];
  ok(
    'owner void_refund -> match voided, dispute_status resolved, ended set',
    !voidRes.error && m5After.status === 'voided' && m5After.dispute_status === 'resolved' &&
      /Dispute voided: No clear winner/.test(m5After.admin_notes || '') && m5After.match_ended_at !== null,
    JSON.stringify({ err: voidRes.error, m5After }),
  );

  await expectError(() => asUser('anon', null, () => db.query(`select * from public.match_twitch_review`)), /permission denied/i, 'anon cannot read match_twitch_review');
  const playerReview = await asUser('authenticated', P1, async () => (await db.query(`select count(*)::int as n from public.match_twitch_review where id=$1`, [M1])).rows[0].n);
  ok('player querying match_twitch_review directly still gets 0 rows', playerReview === 0, String(playerReview));

  // RLS on matches: participant policy + existing staff policy
  const matchVisible = async (uid, id) => asUser('authenticated', uid, async () => (await db.query(`select count(*)::int as n from public.matches where id=$1`, [id])).rows[0].n);
  ok('RLS: player sees own completed match via matches table', (await matchVisible(P1, M2)) === 1);
  ok('RLS: bystander cannot see completed match via matches table', (await matchVisible(P3, M2)) === 0);
  ok('RLS: support with overview.view sees match via matches table', (await matchVisible(SUPPORT, M2)) === 1);
  const policies = await db.query(`select policyname from pg_policies where schemaname='public' and tablename='matches'`);
  ok('RLS policy matches_select_participant exists', policies.rows.some((r) => r.policyname === 'matches_select_participant'));

  // ---------- F. Webhook-shaped rows ----------
  const flagRes = await db.query(
    `insert into public.anti_cheat_flags (type, user_id, username, match_id, dispute_id, detail, source, twitch_event_id)
     values ('stream_offline', $1, 'alpha', $2, $3, 'Twitch EventSub stream.offline: alphatv went offline mid-match at 2026-12-24T12:00:00.000Z. Automatic prize release is frozen until staff reviews the VOD.', 'twitch_eventsub', 'msg-1') returning id`,
    [P1, M1, disp],
  );
  ok('webhook-shaped anti_cheat_flags insert succeeds and links the dispute', Boolean(flagRes.rows[0]?.id));
  await expectError(
    () => db.query(
      `insert into public.anti_cheat_flags (type, user_id, username, match_id, detail, source, twitch_event_id)
       values ('stream_offline', $1, 'alpha', $2, 'duplicate delivery', 'twitch_eventsub', 'msg-1')`,
      [P1, M1],
    ),
    /duplicate key|unique/i,
    'duplicate twitch_event_id rejected by the unique index (idempotent webhook retries)',
  );
  const noteRes = await db.query(
    `insert into public.match_messages (match_id, sender_id, sender_name, sender_role, kind, body)
     values ($1, null, 'System', 'system', 'system', 'Player 1 (@alpha) stream went offline mid-match at 2026-12-24T12:00:00.000Z. Match held for admin review — automatic prize release is frozen.') returning id`,
    [M1],
  );
  ok('webhook-shaped match_messages system note insert succeeds', Boolean(noteRes.rows[0]?.id));

  console.log(results.join('\n'));
  console.log(`\n${results.filter((r) => r.startsWith('PASS')).length} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await db.close();
}
