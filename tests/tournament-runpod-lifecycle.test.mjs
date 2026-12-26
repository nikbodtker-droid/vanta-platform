import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { handleRunpodController } from '../supabase/functions/_shared/runpodController.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

// Resolve Vite-style extensionless imports and stub asset imports so the real Staff
// Console tournament operations, engine, seed data and schedule payload run in Node.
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

const staffOps = await import(pathToFileURL(path.join(ROOT, 'src/lib/staffOps.ts')).href);
const seed = await import(pathToFileURL(path.join(ROOT, 'src/data/seed.ts')).href);
const wakeSchedule = await import(pathToFileURL(path.join(ROOT, 'src/lib/tournamentWakeSchedule.ts')).href);
const scheduleMirror = await import(pathToFileURL(path.join(ROOT, 'src/lib/tournamentScheduleMirror.ts')).href);

const OWNER = '44444444-4444-4444-8444-444444444444';
const T0 = Date.parse('2026-12-25T12:00:00.000Z');
let clock = T0;
const URL = 'https://example.test/functions/v1/runpod-controller';
const POD_ID = 'pod_lifecycle';
const API = 'https://api.runpod.io/v2';
const HEALTH = `https://${POD_ID}-8000.proxy.runpod.net/healthz`;
const ENV = {
  RUNPOD_API_KEY: 'rp_test_key',
  RUNPOD_POD_ID: POD_ID,
  SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
  SUPABASE_URL: 'https://proj.supabase.co',
};

function defaultControllerRow() {
  return {
    id: true,
    provider: 'runpod',
    desired_state: 'sleeping',
    observed_state: 'sleeping',
    pod_status: 'EXITED',
    wake_requested_at: null,
    wake_source: null,
    wake_match_id: null,
    wake_tournament_id: null,
    active_matches: 0,
    idle_since: null,
    awake_since: null,
    sleeping_since: '2026-12-25T00:00:00.000Z',
    last_wake_at: null,
    last_active_at: null,
    last_sleep_at: null,
    last_health_ok_at: null,
    last_checked_at: null,
    last_error: null,
    created_at: '2026-12-25T00:00:00.000Z',
    updated_at: '2026-12-25T00:00:00.000Z',
  };
}

function fakeRunpod() {
  const state = { podStatus: 'EXITED', healthCode: 503, calls: [] };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods/${POD_ID}` && method === 'GET') {
      state.calls.push({ type: 'getPod' });
      return reply({ id: POD_ID, status: state.podStatus, actions: [] });
    }
    if (url === `${API}/pods/${POD_ID}/action` && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      state.calls.push({ type: 'action', action: body.action });
      if (body.action === 'start') {
        state.podStatus = 'STARTING';
        return reply({ id: POD_ID, status: 'STARTING' });
      }
      if (body.action === 'stop') {
        state.podStatus = 'EXITED';
        return reply({ id: POD_ID, status: 'EXITED' });
      }
      return reply({ title: 'Unprocessable Entity', detail: 'bad action' }, 422);
    }
    if (url === HEALTH && method === 'GET') {
      state.calls.push({ type: 'health' });
      return new Response('{}', { status: state.healthCode, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };
  return { state, fetchImpl };
}

function createHarness() {
  const runpod = fakeRunpod();
  const supabase = createFakeSupabase({
    authUsers: { 'tok-owner': { id: OWNER } },
    tables: {
      profiles: [{ id: OWNER, username: 'owner', role: 'owner', staff_status: 'active' }],
      ai_worker_controller: [defaultControllerRow()],
      match_settlements: [],
      matches: [],
      tournaments: [],
      tournament_registrations: [],
      tournament_wake_schedules: [],
      staff_audit_logs: [],
    },
    rpc: {
      ai_worker_ensure_cron_secrets: () => ({ data: true, error: null }),
      // Mirrors public.ai_tournament_schedule_sync from migration 20261225000011.
      ai_tournament_schedule_sync: (args, { tables }) => {
        const rows = tables.tournament_wake_schedules ?? (tables.tournament_wake_schedules = []);
        const existing = rows.find((row) => row.tournament_id === args.p_tournament_id);
        const terminal = ['completed', 'cancelled'];
        const expired = existing ? Date.parse(existing.expires_at) <= clock : false;
        const status = !existing
          ? args.p_status
          : terminal.includes(existing.status)
            ? existing.status
            : existing.status === 'live' && args.p_status === 'scheduled'
              ? 'live'
              : args.p_status;
        const launchPending = !existing
          ? args.p_status === 'live'
          : terminal.includes(existing.status) || terminal.includes(args.p_status)
            ? false
            : args.p_status === 'live'
              ? existing.status !== 'live'
                ? true
                : !expired && Boolean(existing.launch_wake_pending)
              : existing.status === 'live'
                ? Boolean(existing.launch_wake_pending)
                : false;
        const next = {
          tournament_id: args.p_tournament_id,
          starts_at: args.p_starts_at,
          status,
          entrant_count: args.p_entrant_count,
          launch_wake_pending: launchPending,
          expires_at: new Date(clock + 120_000).toISOString(),
        };
        if (existing) Object.assign(existing, next);
        else rows.push(next);
        return { data: true, error: null };
      },
    },
  });

  const call = async (body, opts = {}) => {
    const token = opts.token === undefined ? 'svc-key' : opts.token;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const now = opts.now ?? T0;
    const response = await handleRunpodController(
      new Request(URL, { method: 'POST', headers, body: JSON.stringify(body) }),
      {
        supabase,
        fetch: runpod.fetchImpl,
        getEnv: (name) => ENV[name],
        now: () => now,
      },
    );
    return { status: response.status, data: await response.json() };
  };

  return {
    supabase,
    runpod,
    call,
    row: () => supabase.tables.ai_worker_controller[0],
  };
}

test('Staff Console scheduled tournament lifecycle: create stays asleep, prewarm + launch startPod once, 10-minute idle auto-sleep', async () => {
  const realDateNow = Date.now;
  clock = T0;
  Date.now = () => clock;
  try {
    const h = createHarness();
    const base = seed.createSeedDatabase(T0);
    const db = { ...base, viewRole: 'owner' };
    const battleRoyale = new Set(['warzone', 'fortnite', 'bf6']);
    const game =
      db.games.find((item) => item.status === 'active' && !battleRoyale.has(item.id)) ??
      db.games.find((item) => item.status === 'active') ??
      db.games[0];
    assert.ok(game, 'seed has an active game');
    const startsAt = T0 + 60 * 60_000;

    /* 1) Creating a scheduled tournament in Staff Console never wakes RunPod. */
    const created = staffOps.opCreateTournament(
      db,
      {
        title: 'Staff Prewarm Cup',
        tagline: 'Scheduled Staff Console lifecycle test.',
        game: game.id,
        format: 'Single Elimination',
        bracketMode: '1v1',
        division: 'Open Division',
        entryFee: 10,
        capacity: 4,
        startsAt,
        prizeSplit: [0.5, 0.3, 0.2],
        prizePoolMode: 'dynamic',
        guaranteedPrizePool: null,
      },
      'Scheduled lifecycle test',
    );
    assert.equal(created.ok, true, created.error);
    assert.ok(created.id && created.next);
    let currentDb = created.next;
    let tournament = currentDb.tournaments.find((item) => item.id === created.id);
    assert.ok(tournament);
    assert.equal(tournament.status, 'scheduled');
    assert.equal(tournament.createdInStaffConsole, true);
    assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);
    assert.equal(h.row().observed_state, 'sleeping');
    assert.equal(h.row().last_wake_at, null);

    // Staff Console registrations are local; four entrants fill two Round 1 matches.
    const donor = base.tournaments.find((item) => item.registeredPlayers.length >= 4);
    assert.ok(donor, 'seed tournament has enough registered players');
    const entrants = donor.registeredPlayers.filter((p) => !p.isUser).slice(0, 4).map((p) => ({ ...p, isUser: false }));
    assert.equal(entrants.length, 4);
    tournament = { ...tournament, registeredPlayers: entrants };
    currentDb = {
      ...currentDb,
      tournaments: currentDb.tournaments.map((item) => (item.id === tournament.id ? tournament : item)),
    };

    // AppContext mirrors the schedule through the real coordinator -> RPC.
    const mirror = scheduleMirror.createTournamentScheduleMirror({
      sync: async (payload) => {
        const result = await h.supabase.rpc('ai_tournament_schedule_sync', {
          p_tournament_id: payload.tournamentId,
          p_starts_at: payload.startsAt,
          p_status: payload.status,
          p_entrant_count: payload.entrantCount,
        });
        return !result.error;
      },
      now: () => clock,
    });
    const syncStaffSchedule = async (target) => {
      const payload = wakeSchedule.tournamentWakeScheduleFor(target);
      assert.ok(payload);
      mirror.sync(target);
      await new Promise((resolve) => setImmediate(resolve));
      return payload;
    };
    const scheduledPayload = await syncStaffSchedule(tournament);
    assert.equal(scheduledPayload.status, 'scheduled');
    assert.equal(scheduledPayload.entrantCount, 4);
    assert.equal(h.supabase.tables.tournament_wake_schedules.length, 1);
    assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, false);
    assert.ok(Date.parse(h.supabase.tables.tournament_wake_schedules[0].expires_at) > clock);
    assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);

    // A cron tick well before the 2-minute window keeps the pod asleep at $0/hr.
    clock = T0;
    const early = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(early.status, 200);
    assert.equal(early.data.tick.action, 'already_sleeping');
    assert.equal(early.data.status.state, 'sleeping');
    assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);

    /* 2) Two minutes before scheduled_start_time, the backend cron prewarms once. */
    clock = startsAt - 120_000;
    // AppContext renews the schedule heartbeat while Staff Console runs.
    const prewarmPayload = await syncStaffSchedule(tournament);
    assert.equal(prewarmPayload.status, 'scheduled');
    const prewarm = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(prewarm.status, 200);
    assert.equal(prewarm.data.tick.action, 'wake');
    assert.equal(prewarm.data.tick.transition, 'tournament_prewarm');
    assert.equal(prewarm.data.status.state, 'waking');
    const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;
    const stops = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length;
    assert.equal(starts(), 1);
    assert.equal(h.row().observed_state, 'waking');
    assert.equal(h.row().wake_source, 'tournament');
    assert.equal(h.row().wake_tournament_id, tournament.id);
    assert.equal(h.row().last_wake_at, new Date(clock).toISOString());
    assert.equal(h.row().last_active_at, new Date(clock).toISOString());

    // Worker finishes booting before the bracket launches.
    h.runpod.state.podStatus = 'RUNNING';
    h.runpod.state.healthCode = 200;

    /* Launch: Staff Console arms Round 1 with multiple matches; all their launch wakes fire together. */
    clock = startsAt;
    const launchedResult = staffOps.opSetTournamentStatus(currentDb, tournament.id, 'launch', 'Round 1 launch');
    assert.equal(launchedResult.ok, true, launchedResult.error);
    assert.ok(launchedResult.next);
    currentDb = launchedResult.next;
    const launched = currentDb.tournaments.find((item) => item.id === tournament.id);
    assert.ok(launched);
    assert.equal(launched.status, 'live');
    const round1 = launched.bracket.filter(
      (match) => !match.feederA && !match.feederB && (match.playerA || match.playerB),
    );
    assert.ok(round1.length >= 2, `expected multiple Round 1 matches, got ${round1.length}`);
    await syncStaffSchedule(launched);
    assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, true);

    // The backend cron consumes the launch mirror and calls ensurePodAwake for Round 1 generation.
    const launchTick = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(launchTick.status, 200);
    assert.equal(launchTick.data.tick.action, 'tournament_launch');
    assert.equal(launchTick.data.tick.transition, 'tournament_launch');
    assert.equal(launchTick.data.status.state, 'awake');
    assert.equal(starts(), 1);
    assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, false);

    // Every Round 1 match also sends its launch wake at the same second (worst case).
    const launchWakes = await Promise.all(
      round1.map(() =>
        h.call({ action: 'wake', source: 'tournament', tournament_id: tournament.id }, { now: clock }),
      ),
    );
    for (const wake of launchWakes) {
      assert.equal(wake.status, 200);
      assert.equal(wake.data.ok, true);
      assert.equal(wake.data.status.state, 'awake');
    }
    assert.equal(starts(), 1, 'prewarm startPod must be the only startPod across all Round 1 launch wakes');
    assert.equal(h.row().observed_state, 'awake');
    assert.equal(h.row().idle_since, new Date(clock).toISOString());

    // Every controller row write went through patchRunPodState with the shared timestamp fields,
    // and the atomic claim guard was used only for the single prewarm start.
    const controllerUpdates = h.supabase.calls.updates.filter((update) => update.table === 'ai_worker_controller');
    assert.ok(controllerUpdates.length >= 4);
    for (const update of controllerUpdates) {
      assert.equal(typeof update.patch.updated_at, 'string');
      assert.equal(typeof update.patch.last_checked_at, 'string');
    }
    const claimUpdates = controllerUpdates.filter((update) =>
      update.filters.some((filter) => filter.type === 'in' && filter.col === 'observed_state'),
    );
    assert.equal(claimUpdates.length, 1);
    assert.ok(controllerUpdates.some((update) => update.patch.observed_state === 'waking' && update.patch.last_wake_at));
    assert.ok(controllerUpdates.some((update) => update.patch.observed_state === 'awake' && update.patch.last_active_at));

    /* Round 1 matches are active; then they finish and the 10-minute idle timer runs. */
    h.supabase.tables.match_settlements.push(
      ...round1.map((_, index) => ({ id: `settle-r1-${index}`, status: 'LIVE' })),
    );
    clock = startsAt + 60_000;
    const activeTick = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(activeTick.status, 200);
    assert.equal(activeTick.data.tick.action, 'active_awake');
    assert.equal(activeTick.data.tick.active_matches, round1.length);
    assert.equal(activeTick.data.status.idle_since, null);
    assert.equal(starts(), 1);
    assert.equal(stops(), 0);

    for (const settlement of h.supabase.tables.match_settlements) settlement.status = 'COMPLETED';
    clock = startsAt + 5 * 60_000;
    const idleStart = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(idleStart.data.tick.action, 'idle_wait');
    assert.equal(idleStart.data.tick.active_matches, 0);
    assert.equal(idleStart.data.status.idle_since, new Date(clock).toISOString());
    assert.equal(stops(), 0);

    clock = startsAt + 14 * 60_000; // 9 idle minutes
    const nineMinutes = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(nineMinutes.data.tick.action, 'idle_wait');
    assert.equal(nineMinutes.data.status.grace_seconds_remaining, 60);
    assert.equal(stops(), 0);

    clock = startsAt + 15 * 60_000 + 1000; // 10 idle minutes + 1 second
    const stopped = await h.call({ action: 'tick' }, { now: clock });
    assert.equal(stopped.status, 200);
    assert.equal(stopped.data.tick.action, 'sleep');
    assert.equal(stopped.data.tick.transition, 'stopped');
    assert.equal(stopped.data.status.state, 'sleeping');
    assert.equal(stopped.data.status.label, 'SLEEPING ($0/hr)');
    assert.equal(stopped.data.status.hourly_cost_usd, 0);
    assert.equal(starts(), 1);
    assert.equal(stops(), 1);
    assert.equal(h.row().last_sleep_at, new Date(clock).toISOString());
    assert.equal(h.row().sleeping_since, new Date(clock).toISOString());
    assert.ok(h.row().last_active_at, 'last_active_at is preserved when the pod sleeps');
    const allUpdates = h.supabase.calls.updates.filter((update) => update.table === 'ai_worker_controller');
    assert.ok(allUpdates.some((update) => update.patch.observed_state === 'sleeping' && update.patch.last_sleep_at));

    // Syncing launch/cancel state never wakes or sleeps the pod by itself.
    await syncStaffSchedule({ ...launched, status: 'live' });
    await syncStaffSchedule({ ...launched, status: 'cancelled' });
    assert.equal(starts(), 1);
    assert.equal(stops(), 1);
    assert.equal(h.row().observed_state, 'sleeping');
  } finally {
    Date.now = realDateNow;
  }
});

test('Staff Console schedule mirror coordinator filters seed events, renews heartbeats, retries failures, and syncs terminal state once', async () => {
  let now = T0;
  let ok = true;
  const calls = [];
  const mirror = scheduleMirror.createTournamentScheduleMirror({
    now: () => now,
    sync: async (row) => {
      calls.push(row);
      return ok;
    },
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const base = {
    id: 't_mirror',
    startsAt: T0 + 3_600_000,
    status: 'scheduled',
    registeredPlayers: [{ id: 'a' }, { id: 'b' }],
    createdInStaffConsole: true,
  };

  mirror.sync(base);
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    tournamentId: 't_mirror',
    startsAt: new Date(base.startsAt).toISOString(),
    status: 'scheduled',
    entrantCount: 2,
  });

  // The same schedule inside the same 30-second bucket is not sent twice.
  mirror.sync(base);
  // Seed/demo events without the Staff Console marker are never mirrored.
  mirror.sync({ ...base, createdInStaffConsole: false });
  await flush();
  assert.equal(calls.length, 1);

  // A new 30-second heartbeat bucket renews the backend row.
  now += 30_000;
  mirror.sync(base);
  await flush();
  assert.equal(calls.length, 2);

  // A failed heartbeat sync retries on the next tick in the same bucket.
  now += 30_000;
  ok = false;
  mirror.sync(base);
  await flush();
  assert.equal(calls.length, 3);
  ok = true;
  mirror.sync(base);
  await flush();
  assert.equal(calls.length, 4);

  // Launch changes the key and is sent once; it is not repeated in the same bucket.
  mirror.sync({ ...base, status: 'live' });
  mirror.sync({ ...base, status: 'live' });
  await flush();
  assert.equal(calls.length, 5);
  assert.equal(calls[4].status, 'live');

  // Terminal state syncs once as "final" and is not repeated on later heartbeats.
  mirror.sync({ ...base, status: 'cancelled' });
  await flush();
  mirror.sync({ ...base, status: 'cancelled' });
  now += 60_000;
  mirror.sync({ ...base, status: 'cancelled' });
  await flush();
  assert.equal(calls.length, 6);
  assert.equal(calls[5].status, 'cancelled');
});
