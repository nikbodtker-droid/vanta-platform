// AI referee pipeline migration verification on a real PostgreSQL engine (PGlite =
// PostgreSQL compiled to WebAssembly). Boots an empty database with minimal Supabase
// platform shims, applies every file in supabase/migrations in order, then checks the
// schema, constraints, indexes, RLS and grants added by
// 20261225000001_ai_referee_pipeline.sql.
//
// Usage:
//   npm i --no-save @electric-sql/pglite
//   node scripts/verify-ai-referee-migration.mjs
// Or point PGLITE_DIST at an existing install's dist directory.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runPart3Checks } from './verify-part3-settlement.mjs';
import { runPart4Checks } from './verify-part4-staff-console.mjs';
import { runPart5Checks } from './verify-part5-final-polish.mjs';
import { runPart6Checks } from './verify-part6-team-integration.mjs';
import { runPart7Checks } from './verify-part7-player-profile.mjs';
import { runPart8Checks } from './verify-part8-runpod-controller.mjs';
import { runPart9Checks } from './verify-part9-support-hub.mjs';
import { runPart13Checks } from './verify-part13-timers.mjs';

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
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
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

const OWNER = '44444444-4444-4444-8444-444444444444';
const MANAGER = '77777777-7777-4777-8777-777777777777';
const SUPPORT = '55555555-5555-4555-8555-555555555555';
const HR = '66666666-6666-4666-8666-666666666666';
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const M1 = 'aaaaaaa1-0000-4000-8000-000000000001';
const M2 = 'aaaaaaa2-0000-4000-8000-000000000002';
const T1 = 't_airef_test';
const G1 = 'g_airef_test';
const TM1 = 'bracket-r1-m1';
const ALL_TABLES = [
  'match_telemetry',
  'ai_evidence_artifacts',
  'game_ocr_templates',
  'dispute_cases',
  'anti_cheat_signals',
  'player_dispute_strikes',
  'match_integrity_states',
];

const db = await boot();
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
  const colsOf = async (table) =>
    (
      await db.query(
        `select column_name from information_schema.columns where table_schema='public' and table_name=$1`,
        [table],
      )
    ).rows.map((r) => r.column_name);

  const expectedCols = {
    match_telemetry: [
      'id', 'h2h_match_id', 'tournament_match_id', 'tournament_id', 'player_slot', 'kind', 'source',
      'twitch_user_id', 'twitch_login', 'stream_id', 'stream_started_at', 'clock_seconds', 'recorded_at',
      'passed', 'detail', 'payload', 'created_at',
    ],
    ai_evidence_artifacts: [
      'id', 'h2h_match_id', 'tournament_match_id', 'tournament_id', 'dispute_case_id', 'player_slot',
      'artifact_type', 'source', 'storage_bucket', 'storage_path', 'url', 'twitch_video_id', 'twitch_clip_id',
      'video_seconds', 'mime_type', 'byte_size', 'sha256', 'label', 'metadata', 'created_at',
    ],
    game_ocr_templates: [
      'id', 'game_id', 'name', 'version', 'hud_type', 'frame_width', 'frame_height', 'regions',
      'preprocessing', 'match_patterns', 'ocr_engine', 'is_active', 'notes', 'created_by', 'created_at', 'updated_at',
    ],
    dispute_cases: [
      'id', 'h2h_match_id', 'tournament_match_id', 'tournament_id', 'legacy_dispute_id', 'game_id', 'opened_by',
      'player_a', 'player_b', 'case_type', 'status', 'priority', 'reason', 'details', 'claimed_score_a',
      'claimed_score_b', 'resolution', 'resolution_note', 'resolved_by', 'resolved_at', 'escalated_by',
      'escalated_at', 'ai_summary', 'ai_confidence', 'evidence_deadline', 'metadata', 'created_at', 'updated_at',
    ],
    anti_cheat_signals: [
      'id', 'h2h_match_id', 'tournament_match_id', 'tournament_id', 'dispute_case_id', 'player_id', 'player_slot',
      'signal_type', 'severity', 'status', 'source', 'detail', 'evidence', 'twitch_video_id', 'video_seconds',
      'observed_at', 'resolved_by', 'resolved_at', 'resolution_note', 'created_at',
    ],
    player_dispute_strikes: [
      'id', 'player_id', 'dispute_case_id', 'anti_cheat_signal_id', 'h2h_match_id', 'tournament_match_id',
      'tournament_id', 'strike_type', 'points', 'reason', 'status', 'issued_by', 'expires_at', 'overturned_by',
      'overturned_at', 'overturned_reason', 'metadata', 'created_at', 'updated_at',
    ],
    match_integrity_states: [
      'id', 'scope_key', 'h2h_match_id', 'tournament_match_id', 'tournament_id', 'player_slot', 'game_id',
      'twitch_login', 'game_state', 'review_state', 'early_forfeit', 'spectator_frozen', 'stats', 'final_result',
      'stream_offline_since', 'offline_seconds', 'last_frame_at', 'metadata', 'created_at', 'updated_at',
    ],
  };
  for (const [table, cols] of Object.entries(expectedCols)) {
    const have = await colsOf(table);
    ok(`${table} exists`, have.length > 0);
    const missing = cols.filter((c) => !have.includes(c));
    ok(`${table} has all expected columns`, missing.length === 0, `missing: ${missing.join(', ')}`);
  }

  const rls = async (table) =>
    (
      await db.query(
        `select relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname='public' and c.relname=$1`,
        [table],
      )
    ).rows[0]?.relrowsecurity;
  for (const table of ALL_TABLES) ok(`${table} has RLS enabled`, (await rls(table)) === true);

  // ---------- B. Seed users, game, match, tournament ----------
  for (const [uid, email] of [
    [P1, 'alpha@test.dev'], [P2, 'bravo@test.dev'], [OWNER, 'boss@test.dev'],
    [MANAGER, 'manager@test.dev'], [SUPPORT, 'helper@test.dev'], [HR, 'hr@test.dev'],
  ]) {
    await db.query(`insert into auth.users (id, email) values ($1, $2)`, [uid, email]);
  }
  await db.exec(`
    update public.profiles set role='owner', staff_status='active' where id='${OWNER}';
    update public.profiles set role='manager', staff_status='active' where id='${MANAGER}';
    update public.profiles set role='support', staff_status='active' where id='${SUPPORT}';
    update public.profiles set role='hr', staff_status='active' where id='${HR}';
  `);
  await db.query(
    `insert into public.games_config (id, name, slug, icon, accent) values ($1, 'AI Ref Test Game', 'ai-ref-test-game', '🎮', '#00f0ff')`,
    [G1],
  );
  await db.query(
    `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
     values ($1, $2, 'Test Format', 'locked', 25, $3, $4)`,
    [M1, G1, P1, P2],
  );
  await db.query(
    `insert into public.matches (id, game_id, format_name, status, entry_fee, player_a, player_b)
     values ($1, $2, 'Test Format', 'locked', 25, $3, $4)`,
    [M2, G1, P1, P2],
  );
  await db.query(
    `insert into public.tournaments (id, title, game_id, entry_fee, capacity, bracket_size, starts_at)
     values ($1, 'AI Ref Test Bracket', $2, 10, 8, 8, now())`,
    [T1, G1],
  );

  // ---------- C. game_ocr_templates ----------
  const tplRes = await db.query(
    `insert into public.game_ocr_templates (game_id, name, hud_type, frame_width, frame_height, regions, match_patterns)
     values ($1, 'default', 'gamertag', 1920, 1080,
             '[{"id":"gamertag","x":0.02,"y":0.78,"w":0.3,"h":0.06}]'::jsonb, array['^[A-Za-z0-9_#]{3,24}$'])
     returning id`,
    [G1],
  );
  ok('game_ocr_templates insert succeeds', Boolean(tplRes.rows[0]?.id));
  await expectError(
    () => db.query(`insert into public.game_ocr_templates (game_id, name, hud_type) values ($1, 'second', 'gamertag')`, [G1]),
    /duplicate key|unique/i,
    'only one active OCR template per game + hud_type',
  );
  const tpl2 = await db.query(
    `insert into public.game_ocr_templates (game_id, name, hud_type) values ($1, 'default-scoreboard', 'scoreboard') returning id`,
    [G1],
  );
  ok('second active OCR template with a different hud_type is allowed', Boolean(tpl2.rows[0]?.id));
  await expectError(
    () => db.query(`insert into public.game_ocr_templates (game_id, name, hud_type, is_active) values ($1, 'default', 'kills', false), ($1, 'default', 'timer', false), ($1, 'default', 'gamertag', false)`, [G1]),
    /duplicate key|unique/i,
    'duplicate (game_id, name, version) rejected',
  );
  await expectError(
    () => db.query(`insert into public.game_ocr_templates (game_id, name, hud_type, regions) values ($1, 'bad-regions', 'other', '{"a":1}'::jsonb)`, [G1]),
    /check constraint/i,
    'non-array OCR regions rejected',
  );
  await expectError(
    () => db.query(`insert into public.game_ocr_templates (game_id, name, hud_type) values ('no-such-game', 'x', 'other')`),
    /foreign key/i,
    'OCR template requires an existing game',
  );
  await db.query(`update public.game_ocr_templates set notes = 'updated' where id = $1`, [tplRes.rows[0].id]);
  const tplUpdated = (await db.query(`select updated_at, created_at from public.game_ocr_templates where id = $1`, [tplRes.rows[0].id])).rows[0];
  ok('game_ocr_templates.updated_at trigger keeps a timestamp', Boolean(tplUpdated?.updated_at));

  // ---------- D. dispute_cases ----------
  const caseRes = await db.query(
    `insert into public.dispute_cases (h2h_match_id, game_id, opened_by, player_a, player_b, case_type, reason)
     values ($1, $2, $3, $4, $5, 'score_dispute', 'Opponent reported a lower score') returning id`,
    [M1, G1, P1, P1, P2],
  );
  const caseH2h = caseRes.rows[0].id;
  ok('dispute_cases H2H insert succeeds', Boolean(caseH2h));
  await expectError(
    () => db.query(`insert into public.dispute_cases (h2h_match_id, reason) values ($1, 'Duplicate open case')`, [M1]),
    /duplicate key|unique/i,
    'only one live dispute case per H2H match',
  );
  await expectError(
    () => db.query(`insert into public.dispute_cases (reason) values ('No match scope at all')`),
    /dispute_cases_match_scope_check|check constraint/i,
    'dispute case without any match scope rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.dispute_cases (h2h_match_id, tournament_match_id, tournament_id, reason)
       values ($1, 'bracket-r1-m1', $2, 'Both match scopes set')`,
      [M2, T1],
    ),
    /dispute_cases_match_scope_check|check constraint/i,
    'dispute case with both H2H and tournament match ids rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.dispute_cases (tournament_match_id, reason) values ('bracket-r1-m1', 'Tournament match without tournament')`,
    ),
    /dispute_cases_tournament_scope_check|check constraint/i,
    'tournament dispute case without tournament_id rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.dispute_cases (h2h_match_id, player_a, player_b, reason) values ($1, $2, $2, 'Same player both sides')`,
      [M2, P1],
    ),
    /dispute_cases_distinct_players_check|check constraint/i,
    'dispute case with the same player on both sides rejected',
  );

  const tournCaseRes = await db.query(
    `insert into public.dispute_cases (tournament_match_id, tournament_id, game_id, player_a, player_b, reason)
     values ($1, $2, $3, $4, $5, 'Bracket round 1 score mismatch') returning id`,
    [TM1, T1, G1, P1, P2],
  );
  const caseTourn = tournCaseRes.rows[0].id;
  ok('dispute_cases tournament bracket insert succeeds', Boolean(caseTourn));
  await expectError(
    () => db.query(
      `insert into public.dispute_cases (tournament_match_id, tournament_id, reason) values ($1, $2, 'Duplicate bracket case')`,
      [TM1, T1],
    ),
    /duplicate key|unique/i,
    'only one live dispute case per bracket tournament match',
  );

  await db.query(`update public.dispute_cases set status = 'resolved', resolution = 'award_player_a', resolved_by = $2, resolved_at = now() where id = $1`, [caseH2h, SUPPORT]);
  const reopened = await db.query(
    `insert into public.dispute_cases (h2h_match_id, reason) values ($1, 'Second case after the first was resolved') returning id`,
    [M1],
  );
  ok('a new case is allowed after the previous one is resolved', Boolean(reopened.rows[0]?.id));
  const caseH2h2 = reopened.rows[0].id;
  await expectError(
    () => db.query(`update public.dispute_cases set resolution = 'bogus' where id = $1`, [caseH2h]),
    /dispute_cases_resolution_check|check constraint/i,
    'invalid dispute resolution rejected',
  );
  await expectError(
    () => db.query(`update public.dispute_cases set ai_confidence = 1.5 where id = $1`, [caseH2h]),
    /dispute_cases_ai_confidence_check|check constraint/i,
    'ai_confidence outside 0..1 rejected',
  );

  // ---------- E. match_telemetry ----------
  const telA = await db.query(
    `insert into public.match_telemetry (h2h_match_id, player_slot, kind, source, twitch_login, stream_id,
       stream_started_at, passed, payload)
     values ($1, 'player1', 'bitrate', 'ffprobe', 'alpha', 'stream-1', now(), true,
       '{"bitrate_kbps": 6200, "width": 1920, "height": 1080, "fps": 60}'::jsonb) returning id`,
    [M1],
  );
  ok('match_telemetry H2H insert succeeds', Boolean(telA.rows[0]?.id));
  const telB = await db.query(
    `insert into public.match_telemetry (tournament_match_id, tournament_id, player_slot, kind, source, payload)
     values ($1, $2, 'player2', 'marker', 'twitch_helix', '{"marker_id": "m-start"}'::jsonb) returning id`,
    [TM1, T1],
  );
  ok('match_telemetry tournament match insert succeeds', Boolean(telB.rows[0]?.id));
  await expectError(
    () => db.query(`insert into public.match_telemetry (kind) values ('bitrate')`),
    /match_telemetry_match_scope_check|check constraint/i,
    'telemetry without match scope rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.match_telemetry (h2h_match_id, tournament_match_id, tournament_id, kind) values ($1, $2, $3, 'bitrate')`,
      [M1, TM1, T1],
    ),
    /match_telemetry_match_scope_check|check constraint/i,
    'telemetry with both H2H and tournament ids rejected',
  );
  await expectError(
    () => db.query(`insert into public.match_telemetry (tournament_match_id, kind) values ('bracket-r1-m1', 'bitrate')`),
    /match_telemetry_tournament_scope_check|check constraint/i,
    'telemetry for a tournament match without tournament_id rejected',
  );
  await expectError(
    () => db.query(`insert into public.match_telemetry (h2h_match_id, kind) values ($1, 'made_up_kind')`, [M1]),
    /match_telemetry_kind_check|check constraint/i,
    'unknown telemetry kind rejected',
  );

  // ---------- F. ai_evidence_artifacts ----------
  const artH2h = await db.query(
    `insert into public.ai_evidence_artifacts (h2h_match_id, dispute_case_id, player_slot, artifact_type, source,
       url, twitch_clip_id, video_seconds, sha256, label)
     values ($1, $2, 'player1', 'clip', 'gatekeeper', 'https://clips.twitch.tv/ExampleClip', 'ExampleClip', 42.5,
       repeat('a', 64), 'pre-match clip') returning id`,
    [M1, caseH2h],
  );
  ok('ai_evidence_artifacts H2H clip insert succeeds', Boolean(artH2h.rows[0]?.id));
  const artTourn = await db.query(
    `insert into public.ai_evidence_artifacts (tournament_match_id, tournament_id, artifact_type, source, storage_bucket, storage_path)
     values ($1, $2, 'frame', 'ai_referee', 'evidence', 't_airef/r1-m1/frame-001.jpg') returning id`,
    [TM1, T1],
  );
  ok('ai_evidence_artifacts tournament frame insert succeeds', Boolean(artTourn.rows[0]?.id));
  await expectError(
    () => db.query(`insert into public.ai_evidence_artifacts (h2h_match_id, artifact_type) values ($1, 'frame')`, [M1]),
    /ai_evidence_artifacts_locator_check|check constraint/i,
    'artifact without url/storage/clip/case locator rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.ai_evidence_artifacts (h2h_match_id, artifact_type, url, sha256) values ($1, 'frame', 'https://x.test/a.jpg', 'not-a-sha')`,
      [M1],
    ),
    /ai_evidence_artifacts_sha256_check|check constraint/i,
    'invalid sha256 rejected',
  );
  await expectError(
    () => db.query(
      `insert into public.ai_evidence_artifacts (h2h_match_id, tournament_match_id, tournament_id, artifact_type, url)
       values ($1, $2, $3, 'frame', 'https://x.test/a.jpg')`,
      [M1, TM1, T1],
    ),
    /ai_evidence_artifacts_match_scope_check|check constraint/i,
    'artifact with both match scopes rejected',
  );
  await expectError(
    () => db.query(`insert into public.ai_evidence_artifacts (h2h_match_id, dispute_case_id, artifact_type, url) values ($1, gen_random_uuid(), 'frame', 'https://x.test/a.jpg')`, [M1]),
    /foreign key/i,
    'artifact linked to an unknown dispute case rejected',
  );

  // ---------- G. anti_cheat_signals ----------
  const sigH2h = await db.query(
    `insert into public.anti_cheat_signals (h2h_match_id, dispute_case_id, player_id, player_slot, signal_type, severity,
       source, detail, evidence)
     values ($1, $2, $3, 'player1', 'low_bitrate', 'high', 'ffprobe', '720p60 sampled at 3100 kbps (minimum 4500 kbps)',
       '{"measured_kbps": 3100, "required_kbps": 4500}'::jsonb) returning id`,
    [M1, caseH2h, P1],
  );
  const sigId = sigH2h.rows[0].id;
  ok('anti_cheat_signals H2H insert succeeds', Boolean(sigId));
  const sigTourn = await db.query(
    `insert into public.anti_cheat_signals (tournament_match_id, tournament_id, player_slot, signal_type, source, detail)
     values ($1, $2, 'player2', 'hud_blocked', 'gatekeeper', 'In-game gamertag is covered by a webcam overlay') returning id`,
    [TM1, T1],
  );
  ok('anti_cheat_signals tournament insert succeeds', Boolean(sigTourn.rows[0]?.id));
  for (const [label, sql, params] of [
    ['signal without match scope rejected', `insert into public.anti_cheat_signals (signal_type, detail) values ('hud_blocked', 'x')`, []],
    ['signal with both match scopes rejected', `insert into public.anti_cheat_signals (h2h_match_id, tournament_match_id, tournament_id, signal_type, detail) values ($1, $2, $3, 'hud_blocked', 'x')`, [M1, TM1, T1]],
    ['signal for a tournament match without tournament_id rejected', `insert into public.anti_cheat_signals (tournament_match_id, signal_type, detail) values ('bracket-r1-m1', 'hud_blocked', 'x')`, []],
    ['unknown signal_type rejected', `insert into public.anti_cheat_signals (h2h_match_id, signal_type, detail) values ($1, 'made_up', 'x')`, [M1]],
    ['unknown signal severity rejected', `insert into public.anti_cheat_signals (h2h_match_id, signal_type, severity, detail) values ($1, 'hud_blocked', 'extreme', 'x')`, [M1]],
  ]) {
    await expectError(() => db.query(sql, params), /check constraint/i, label);
  }
  await db.query(`update public.anti_cheat_signals set status = 'confirmed', resolved_by = $2, resolved_at = now(), resolution_note = 'Confirmed from VOD' where id = $1`, [sigId, MANAGER]);
  const sigUpd = (await db.query(`select status, resolved_by from public.anti_cheat_signals where id = $1`, [sigId])).rows[0];
  ok('staff can confirm an anti-cheat signal (service role update)', sigUpd.status === 'confirmed' && sigUpd.resolved_by === MANAGER);

  // ---------- H. player_dispute_strikes ----------
  const strikeRes = await db.query(
    `insert into public.player_dispute_strikes (player_id, dispute_case_id, anti_cheat_signal_id, h2h_match_id,
       strike_type, points, reason, issued_by)
     values ($1, $2, $3, $4, 'false_dispute', 1, 'Filed a dispute with no evidence after the VOD showed the reported score', $5)
     returning id`,
    [P1, caseH2h2, sigId, M1, OWNER],
  );
  const strikeId = strikeRes.rows[0].id;
  ok('player_dispute_strikes H2H-linked insert succeeds', Boolean(strikeId));
  await expectError(
    () => db.query(
      `insert into public.player_dispute_strikes (player_id, dispute_case_id, strike_type, reason)
       values ($1, $2, 'false_dispute', 'Duplicate active strike for the same case')`,
      [P1, caseH2h2],
    ),
    /duplicate key|unique/i,
    'duplicate active strike for the same case/player/type rejected',
  );
  const strikeTourn = await db.query(
    `insert into public.player_dispute_strikes (player_id, dispute_case_id, tournament_match_id, tournament_id, strike_type, points, reason)
     values ($1, $2, $3, $4, 'cheating', 3, 'Confirmed HUD blocker in bracket round 1') returning id`,
    [P2, caseTourn, TM1, T1],
  );
  ok('player_dispute_strikes tournament-linked insert succeeds', Boolean(strikeTourn.rows[0]?.id));
  await expectError(
    () => db.query(
      `insert into public.player_dispute_strikes (player_id, tournament_match_id, strike_type, reason)
       values ($1, 'bracket-r1-m1', 'cheating', 'Tournament match without tournament')`,
      [P2],
    ),
    /player_dispute_strikes_tournament_scope_check|check constraint/i,
    'strike with tournament_match_id but no tournament_id rejected',
  );
  await expectError(
    () => db.query(`insert into public.player_dispute_strikes (player_id, strike_type, points, reason) values ($1, 'cheating', 0, 'Zero points')`, [P1]),
    /player_dispute_strikes_points_check|check constraint/i,
    'strike points outside 1..100 rejected',
  );
  await db.query(`update public.player_dispute_strikes set status = 'overturned', overturned_by = $2, overturned_at = now(), overturned_reason = 'Evidence reviewed again' where id = $1`, [strikeId, OWNER]);
  const strikeAgain = await db.query(
    `insert into public.player_dispute_strikes (player_id, dispute_case_id, strike_type, reason) values ($1, $2, 'false_dispute', 'Re-issued after overturn') returning id`,
    [P1, caseH2h2],
  );
  ok('a new active strike is allowed after the previous one was overturned', Boolean(strikeAgain.rows[0]?.id));

  // ---------- H2. match_integrity_states + Part 2 signal types + vision templates ----------
  const intH2h = await db.query(
    `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, game_id, twitch_login, game_state,
       review_state, spectator_frozen, stats, final_result, last_frame_at, metadata)
     values ($1, $2, 'player1', (select id from public.games_config where id = 'pubg'), 'novaclutch', 'FINAL', 'NONE', true,
       '{"kills": 4, "damage": 1245, "placement": 3}'::jsonb,
       '{"outcome": "defeat", "stats": {"kills": 4, "damage": 1245, "placement": 3}, "tiebreaker": {"rule": "TIEBREAKER_DAMAGE"}}'::jsonb,
       now(), '{"scope": "h2h"}'::jsonb) returning id`,
    [`h2h:${M1}:player1`, M1],
  );
  const intH2hId = intH2h.rows[0].id;
  ok('match_integrity_states H2H insert succeeds', Boolean(intH2hId));
  await db.query(
    `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, game_state, early_forfeit, metadata)
     values ($1, $2, 'player2', 'EARLY_FORFEIT', true, '{"scope": "h2h-second-slot"}'::jsonb)`,
    [`h2h:${M1}:player2`, M1],
  );
  const intTourn = await db.query(
    `insert into public.match_integrity_states (scope_key, tournament_match_id, tournament_id, player_slot, game_id,
       game_state, review_state, stream_offline_since, offline_seconds, metadata)
     values ($1, $2, $3, 'player2', (select id from public.games_config where id = 'warzone'), 'ACTIVE', 'INTERRUPTED_REVIEW',
       now() - interval '22 seconds', 22.5, '{"scope": "tournament"}'::jsonb) returning id`,
    [`tour:${T1}:${TM1}:player2`, TM1, T1],
  );
  const intTournId = intTourn.rows[0].id;
  ok('match_integrity_states tournament INTERRUPTED_REVIEW insert succeeds', Boolean(intTournId));
  const intCs2 = await db.query(
    `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, game_id, game_state, metadata)
     values ($1, $2, 'player1', 'counter_strike_2', 'ACTIVE', '{"template_source": "bundled"}'::jsonb) returning id`,
    [`h2h:${M1}:cs2`, M1],
  );
  ok('match_integrity_states accepts bundled-only game_id counter_strike_2 (game_id is text, not a FK)', Boolean(intCs2.rows[0]?.id));
  for (const [label, sql, params, pattern] of [
    ['integrity state without match scope rejected',
      `insert into public.match_integrity_states (scope_key, player_slot) values ('h2h:noscope:player1', 'player1')`, [], /check constraint/i],
    ['integrity state with both match scopes rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, tournament_match_id, tournament_id, player_slot) values ('h2h:both:player1', $1, $2, $3, 'player1')`, [M1, TM1, T1], /check constraint/i],
    ['integrity state for a tournament match without tournament_id rejected',
      `insert into public.match_integrity_states (scope_key, tournament_match_id, player_slot) values ('tour:notournament:x:player1', 'bracket-r1-m1', 'player1')`, [], /check constraint/i],
    ['integrity state with invalid scope_key prefix rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot) values ('bad-prefix-key', $1, 'player1')`, [M1], /check constraint/i],
    ['integrity state with invalid player_slot rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot) values ('h2h:bads lot:player3', $1, 'player3')`, [M1], /check constraint/i],
    ['integrity state with unknown game_state rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, game_state) values ('h2h:badstate:player1', $1, 'player1', 'PLAYING')`, [M1], /check constraint/i],
    ['integrity state with unknown review_state rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, review_state) values ('h2h:badreview:player1', $1, 'player1', 'BANNED')`, [M1], /check constraint/i],
    ['INTERRUPTED_REVIEW without offline duration rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, review_state) values ('h2h:noduration:player1', $1, 'player1', 'INTERRUPTED_REVIEW')`, [M1], /check constraint/i],
    ['duplicate match_integrity_states scope_key rejected',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot) values ($1, $2, 'player1')`, [`h2h:${M1}:player1`, M1], /duplicate key|unique/i],
    ['integrity state stats must be a JSON object',
      `insert into public.match_integrity_states (scope_key, h2h_match_id, player_slot, stats) values ('h2h:badstats:player1', $1, 'player1', '[]'::jsonb)`, [M1], /check constraint/i],
  ]) {
    await expectError(() => db.query(sql, params), pattern, label);
  }
  const sigForfeit = await db.query(
    `insert into public.anti_cheat_signals (h2h_match_id, player_slot, signal_type, severity, source, detail, evidence)
     values ($1, 'player1', 'early_forfeit', 'high', 'ai_referee', 'Active gameplay moved to main menu without a result screen',
       '{"game_state": "EARLY_FORFEIT", "review_state": "EARLY_FORFEIT_REVIEW"}'::jsonb) returning id`,
    [M1],
  );
  ok('anti_cheat_signals early_forfeit insert succeeds', Boolean(sigForfeit.rows[0]?.id));
  const sigInterrupted = await db.query(
    `insert into public.anti_cheat_signals (tournament_match_id, tournament_id, player_slot, signal_type, severity, source, detail, evidence)
     values ($1, $2, 'player2', 'stream_interrupted', 'critical', 'twitch_helix',
       'Twitch stream.offline lasted 22.5s mid-match (above the 15s threshold)',
       '{"offline_seconds": 22.5, "review_state": "INTERRUPTED_REVIEW"}'::jsonb) returning id`,
    [TM1, T1],
  );
  ok('anti_cheat_signals stream_interrupted insert succeeds', Boolean(sigInterrupted.rows[0]?.id));
  await expectError(
    () => db.query(`insert into public.anti_cheat_signals (h2h_match_id, signal_type, detail) values ($1, 'not_a_signal', 'x')`, [M1]),
    /check constraint/i,
    'unknown signal_type still rejected after Part 2 constraint extension',
  );

  const asJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const tmplRows = (
    await db.query(
      `select id, game_id, name, version, hud_type, regions, preprocessing, match_patterns, ocr_engine
         from public.game_ocr_templates order by game_id, name`,
    )
  ).rows;
  const visionRows = tmplRows.filter((r) => String(r.name).includes('-vision-'));
  ok('vision OCR templates seeded for configured games', visionRows.length === 42, `rows=${visionRows.length}`);
  const cfgGameIds = (await db.query(`select id from public.games_config`)).rows.map((r) => r.id);
  const tmplGameIds = [...new Set(visionRows.map((r) => r.game_id))].sort();
  ok('every vision template game_id exists in games_config', visionRows.every((r) => cfgGameIds.includes(r.game_id)), `games=${tmplGameIds.join(',')}`);
  ok('no vision template is seeded for an unconfigured game', tmplGameIds.every((g) => cfgGameIds.includes(g)), `unexpected=${tmplGameIds.filter((g) => !cfgGameIds.includes(g)).join(',')}`);
  for (const gameId of ['pubg', 'bf6', 'warzone', 'bo6', 'bo7', 'mw4', 'cod-legacy', 'fortnite', 'r6siege', 'apex', 'valorant', 'madden27', 'nba2k27', 'fc27', 'cfb27']) {
    ok(`vision templates present for ${gameId}`, tmplGameIds.includes(gameId));
  }
  ok('vision templates cover 15 configured games', tmplGameIds.length === 15, `games=${tmplGameIds.length}`);
  ok('unconfigured counter_strike_2 has no DB template row (bundled fallback only, catalog not changed)', !tmplGameIds.includes('counter_strike_2'));
  ok('all vision templates use hud_type in (other, kills, scoreboard, placement, timer)', visionRows.every((r) => ['other', 'kills', 'scoreboard', 'placement', 'timer'].includes(r.hud_type)));
  ok('all vision templates use ocr_engine=paddleocr', visionRows.every((r) => r.ocr_engine === 'paddleocr'));
  ok('all vision template regions are JSON arrays', visionRows.every((r) => Array.isArray(asJson(r.regions))));
  ok('all vision template preprocessing values are JSON objects', visionRows.every((r) => {
    const p = asJson(r.preprocessing);
    return p !== null && typeof p === 'object' && !Array.isArray(p);
  }));
  ok('all vision template rows carry distinct (game_id, name, version) keys', new Set(visionRows.map((r) => `${r.game_id}|${r.name}|${r.version}`)).size === visionRows.length);
  ok('every configured game has one active vision row per hud_type', visionRows.every((r) => r.hud_type && r.name && r.version === 1));
  const pubgHudTypes = visionRows.filter((r) => r.game_id === 'pubg').map((r) => r.hud_type).sort();
  ok('PUBG has metadata, live HUD and summary vision rows', ['kills', 'other', 'placement'].every((h) => pubgHudTypes.includes(h)) && pubgHudTypes.length === 3, `hud_types=${pubgHudTypes.join(',')}`);
  const pubgRegions = visionRows.filter((r) => r.game_id === 'pubg').flatMap((r) => asJson(r.regions));
  ok('PUBG vision rows define live_kills and live_alive regions', pubgRegions.some((x) => x?.id === 'live_kills') && pubgRegions.some((x) => x?.id === 'live_alive'));
  const pubgSummary = pubgRegions.find((x) => x?.role === 'summary');
  const pubgCols = (pubgSummary?.columns || []).map((c) => c.field);
  ok('PUBG summary anchors placement, kills, assists and damage columns to the gamertag row', ['placement', 'kills', 'assists', 'damage'].every((f) => pubgCols.includes(f)) && pubgSummary?.row_locked === true);

  // ---------- I. Grants + RLS ----------
  const priv = async (role, table, action) =>
    (await db.query(`select has_table_privilege($1, $2, $3) as p`, [role, `public.${table}`, action])).rows[0].p;
  for (const table of ALL_TABLES) {
    ok(`authenticated can SELECT ${table}`, (await priv('authenticated', table, 'SELECT')) === true);
    ok(`anon cannot SELECT ${table}`, (await priv('anon', table, 'SELECT')) === false);
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      ok(`authenticated cannot ${action} ${table}`, (await priv('authenticated', table, action)) === false);
      ok(`anon cannot ${action} ${table}`, (await priv('anon', table, action)) === false);
    }
    ok(`service_role can INSERT ${table}`, (await priv('service_role', table, 'INSERT')) === true);
  }

  const countAs = async (uid, table) =>
    asUser('authenticated', uid, async () => (await db.query(`select count(*)::int as n from public.${table}`)).rows[0].n);

  for (const table of ALL_TABLES) {
    for (const [label, uid] of [['owner', OWNER], ['manager', MANAGER], ['support', SUPPORT]]) {
      const n = await countAs(uid, table);
      ok(`${label} can read ${table} rows through RLS`, n > 0, `count=${n}`);
    }
    for (const [label, uid] of [['hr', HR], ['player', P1]]) {
      const n = await countAs(uid, table);
      ok(`${label} cannot read ${table} rows through RLS`, n === 0, `count=${n}`);
    }
  }

  await asUser('anon', null, async () => {
    await expectError(
      () => db.query(`select count(*) from public.dispute_cases`),
      /permission denied/i,
      'anon SELECT on dispute_cases fails at the privilege layer',
    );
  });
  await asUser('authenticated', OWNER, async () => {
    await expectError(
      () => db.query(
        `insert into public.match_telemetry (h2h_match_id, kind) values ($1, 'bitrate')`,
        [M1],
      ),
      /permission denied/i,
      'owner (authenticated) cannot INSERT telemetry directly',
    );
    await expectError(
      () => db.query(`update public.dispute_cases set status = 'voided' where id = $1`, [caseH2h2]),
      /permission denied/i,
      'owner (authenticated) cannot UPDATE dispute cases directly',
    );
    await expectError(
      () => db.query(`delete from public.anti_cheat_signals where id = $1`, [sigId]),
      /permission denied/i,
      'owner (authenticated) cannot DELETE anti-cheat signals directly',
    );
  });
  await asUser('service_role', null, async () => {
    const res = await db.query(
      `insert into public.match_telemetry (tournament_match_id, tournament_id, kind, source, passed, payload)
       values ($1, $2, 'hud_check', 'gatekeeper', true, '{"gamertag": "NovaStriker"}'::jsonb) returning id`,
      [TM1, T1],
    );
    ok('service_role can INSERT match_telemetry', Boolean(res.rows[0]?.id));
    const ups = await db.query(
      `insert into public.match_integrity_states (scope_key, tournament_match_id, tournament_id, player_slot, game_id,
         game_state, review_state, offline_seconds, metadata)
       values ($1, $2, $3, 'player2', (select id from public.games_config where id = 'warzone'), 'ACTIVE', 'INTERRUPTED_REVIEW', 31.0, '{}'::jsonb)
       on conflict (scope_key) do update set review_state = excluded.review_state, offline_seconds = excluded.offline_seconds, updated_at = now()
       returning id`,
      [`tour:${T1}:${TM1}:player2`, TM1, T1],
    );
    const upsRow = (await db.query(`select review_state, offline_seconds from public.match_integrity_states where id = $1`, [intTournId])).rows[0];
    ok('service_role upsert on match_integrity_states scope_key updates the existing row',
      ups.rows[0]?.id === intTournId && upsRow.review_state === 'INTERRUPTED_REVIEW' && Number(upsRow.offline_seconds) === 31);
    const sel = await db.query(`select count(*)::int as n from public.dispute_cases`);
    ok('service_role can read every dispute case', sel.rows[0].n >= 3, `count=${sel.rows[0].n}`);
  });

  // ---------- J. Match deletion cascades only match-scoped rows ----------
  await db.query(`delete from public.matches where id = $1`, [M1]);
  const telLeft = (await db.query(`select count(*)::int as n from public.match_telemetry where h2h_match_id = $1`, [M1])).rows[0].n;
  ok('deleting a H2H match cascades its telemetry rows', telLeft === 0);
  const casesLeft = (await db.query(`select count(*)::int as n from public.dispute_cases where h2h_match_id = $1`, [M1])).rows[0].n;
  ok('deleting a H2H match cascades its dispute cases', casesLeft === 0);
  const strikeStill = (await db.query(`select count(*)::int as n from public.player_dispute_strikes where id = $1`, [strikeId])).rows[0].n;
  ok('player strikes survive match deletion', strikeStill === 1);
  const intLeft = (await db.query(`select count(*)::int as n from public.match_integrity_states where h2h_match_id = $1`, [M1])).rows[0].n;
  ok('deleting a H2H match cascades its match_integrity_states rows', intLeft === 0);
  const intTournStill = (await db.query(`select count(*)::int as n from public.match_integrity_states where id = $1`, [intTournId])).rows[0].n;
  ok('tournament match_integrity_states survive H2H match deletion', intTournStill === 1);

  // ---------- K. Part 3: Module D live watch + Module E blind settlement ----------
  await runPart3Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT });

  // ---------- L. Part 4: Staff Console upgrades (AI verdict, signals, Game Mapper) ----------
  await runPart4Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT });

  // ---------- M. Part 5: final operational polish add-on ----------
  await runPart5Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT });

  // ---------- N. Part 6: 2v2 / 3v3 / 4v4 team match integration ----------
  await runPart6Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT });

  // ---------- O. Part 7: Player Profile Page + Staff / HR / Manager / Owner Player Inspector ----------
  await runPart7Checks({ db, asUser, ok, expectError, P1, P2, OWNER, MANAGER, SUPPORT });

  // ---------- P. Part 8: RunPod AI worker Wake/Sleep controller ----------
  await runPart8Checks({ db, asUser, ok, expectError, OWNER, MANAGER, SUPPORT });

  // ---------- Q. Part 9: Unified Support & Live Chat Hub + staff-only dispute cards ----------
  await runPart9Checks({ db, asUser, ok, expectError, OWNER, MANAGER, SUPPORT, P1, P2 });

  // ---------- R. Part 13: three-stage Match Room timers + AI dispute window ----------
  await runPart13Checks({ db, asUser, ok, expectError, OWNER, SUPPORT, P1, P2 });

  // ---------- S. Private evidence Storage buckets + 7-day purge metadata ----------
  const buckets = await db.query(
    `select id, public from storage.buckets where id in ('match-evidence', 'vision-evidence') order by id`,
  );
  ok(
    'private match-evidence and vision-evidence Storage buckets exist',
    buckets.rows.length === 2 && buckets.rows.every((row) => row.public === false),
    JSON.stringify(buckets.rows),
  );
  const bucketPolicies = await db.query(
    `select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects'
     and policyname in ('match_evidence_select', 'match_evidence_insert', 'vision_evidence_staff_read')`,
  );
  const policyNames = bucketPolicies.rows.map((row) => row.policyname).sort();
  ok(
    'match-evidence room RLS and vision-evidence staff-read policy exist',
    policyNames.join(',') === 'match_evidence_insert,match_evidence_select,vision_evidence_staff_read',
    policyNames.join(','),
  );
  const purgeDefault = await db.query(
    `select column_default from information_schema.columns
     where table_schema = 'public' and table_name = 'ai_evidence_artifacts' and column_name = 'purge_after'`,
  );
  ok(
    'ai_evidence_artifacts.purge_after defaults to a 7-day retention window',
    /7 days/i.test(String(purgeDefault.rows[0]?.column_default ?? '')),
    String(purgeDefault.rows[0]?.column_default ?? ''),
  );

  // ---------- U. RunPod multi-pod registry + sticky match routes ----------
  const podTable = await db.query(
    `select relrowsecurity from pg_class where oid = 'public.ai_worker_pods'::regclass`,
  );
  ok('ai_worker_pods exists with RLS enabled', podTable.rows[0]?.relrowsecurity === true);
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select * from public.ai_worker_pods`)),
    /permission denied/i,
    'authenticated users cannot read ai_worker_pods directly',
  );
  const routeTable = await db.query(
    `select relrowsecurity from pg_class where oid = 'public.ai_worker_match_routes'::regclass`,
  );
  ok('ai_worker_match_routes exists with RLS enabled', routeTable.rows[0]?.relrowsecurity === true);
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select * from public.ai_worker_match_routes`)),
    /permission denied/i,
    'authenticated users cannot read ai_worker_match_routes directly',
  );
  await asUser('service_role', null, async () => {
    await db.query(
      `insert into public.ai_worker_match_routes (match_id, target_base) values ('route_verify_1', 'https://pod-a-8000.proxy.runpod.net')`,
    );
    const first = (await db.query(`select target_base from public.ai_worker_match_routes where match_id = 'route_verify_1'`)).rows[0];
    await db.query(
      `insert into public.ai_worker_match_routes (match_id, target_base) values ('route_verify_1', 'https://pod-b-8000.proxy.runpod.net')
       on conflict (match_id) do nothing`,
    );
    const kept = (await db.query(`select target_base from public.ai_worker_match_routes where match_id = 'route_verify_1'`)).rows[0];
    await db.query(
      `insert into public.ai_worker_match_routes (match_id, target_base) values ('route_verify_1', 'https://pod-b-8000.proxy.runpod.net')
       on conflict (match_id) do update set target_base = excluded.target_base`,
    );
    const moved = (await db.query(`select target_base from public.ai_worker_match_routes where match_id = 'route_verify_1'`)).rows[0];
    ok('service_role can claim, keep first-writer and move a sticky match route',
      first?.target_base === 'https://pod-a-8000.proxy.runpod.net' &&
        kept?.target_base === 'https://pod-a-8000.proxy.runpod.net' &&
        moved?.target_base === 'https://pod-b-8000.proxy.runpod.net',
      JSON.stringify({ first, kept, moved }));
  });

  console.log(results.join('\n'));
  console.log(`\n${results.filter((r) => r.startsWith('PASS')).length} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
} finally {
  await db.close();
}
