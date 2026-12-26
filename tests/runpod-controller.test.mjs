import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handleRunpodController } from '../supabase/functions/_shared/runpodController.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

const OWNER = '44444444-4444-4444-8444-444444444444';
const MANAGER = '77777777-7777-4777-8777-777777777777';
const SUPPORT = '55555555-5555-4555-8555-555555555555';
const HR = '66666666-6666-4666-8666-666666666666';
const PLAYER1 = '11111111-1111-4111-8111-111111111111';
const PLAYER2 = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '33333333-3333-4333-8333-333333333333';
const MATCH_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const DONE_MATCH_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
const URL = 'https://example.test/functions/v1/runpod-controller';
const POD_ID = 'pod_test';
const API = 'https://api.runpod.io/v2';
const HEALTH = `https://${POD_ID}-8000.proxy.runpod.net/healthz`;

const ENV = {
  RUNPOD_API_KEY: 'rp_test_key',
  RUNPOD_POD_ID: POD_ID,
  SUPABASE_SERVICE_ROLE_KEY: 'svc-key',
  SUPABASE_URL: 'https://proj.supabase.co',
};

const T0 = Date.parse('2026-12-25T12:00:00.000Z');

function defaultControllerRow(overrides = {}) {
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
    ...overrides,
  };
}

function fakeRunpod({ podStatus = 'EXITED', healthCode = 503 } = {}) {
  const state = { podStatus, healthCode, calls: [] };
  function reply(body, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }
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

function setup({ rowOverrides = {}, settlements = [], runpod = fakeRunpod() } = {}) {
  const supabase = createFakeSupabase({
    authUsers: {
      'tok-owner': { id: OWNER },
      'tok-manager': { id: MANAGER },
      'tok-support': { id: SUPPORT },
      'tok-hr': { id: HR },
      'tok-player1': { id: PLAYER1 },
      'tok-player2': { id: PLAYER2 },
      'tok-outsider': { id: OUTSIDER },
    },
    tables: {
      profiles: [
        { id: OWNER, username: 'owner', role: 'owner', staff_status: 'active' },
        { id: MANAGER, username: 'manager', role: 'manager', staff_status: 'active' },
        { id: SUPPORT, username: 'helper', role: 'support', staff_status: 'active' },
        { id: HR, username: 'hr', role: 'hr', staff_status: 'active' },
        { id: PLAYER1, username: 'alpha', role: 'player', staff_status: 'invited' },
        { id: PLAYER2, username: 'bravo', role: 'player', staff_status: 'invited' },
        { id: OUTSIDER, username: 'charlie', role: 'player', staff_status: 'invited' },
      ],
      ai_worker_controller: [defaultControllerRow(rowOverrides)],
      matches: [
        { id: MATCH_ID, status: 'open', player_a: PLAYER1, player_b: null, teammate1_id: null, teammate2_id: null },
        { id: DONE_MATCH_ID, status: 'completed', player_a: PLAYER1, player_b: PLAYER2, teammate1_id: null, teammate2_id: null },
      ],
      match_settlements: settlements,
      tournaments: [],
      tournament_registrations: [],
      tournament_wake_schedules: [],
      staff_audit_logs: [],
    },
    rpc: {
      ai_worker_ensure_cron_secrets: () => ({ data: true, error: null }),
    },
  });
  let clock = T0;
  const calls = async (body, opts = {}) => {
    const token = opts.token === undefined ? 'tok-owner' : opts.token;
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = new Request(URL, { method: 'POST', headers, body: JSON.stringify(body) });
    const response = await handleRunpodController(req, {
      supabase,
      fetch: runpod.fetchImpl,
      getEnv: (name) => (opts.env ?? ENV)[name],
      now: () => (opts.now === undefined ? clock : opts.now),
    });
    const data = await response.json();
    return { status: response.status, data };
  };
  return {
    supabase,
    runpod,
    calls,
    row: () => supabase.tables.ai_worker_controller[0],
    setClock(ms) {
      clock = ms;
    },
    getClock() {
      return clock;
    },
    advance(ms) {
      clock += ms;
    },
  };
}

async function invokeWithFetch(h, fetchImpl, body, { token = 'tok-owner', now = T0 } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await handleRunpodController(
    new Request(URL, { method: 'POST', headers, body: JSON.stringify(body) }),
    { supabase: h.supabase, fetch: fetchImpl, getEnv: (name) => ENV[name], now: () => now },
  );
  return { status: response.status, data: await response.json() };
}

test('unconfigured RunPod env never calls RunPod; status is unconfigured; anon is rejected', async () => {
  const h = setup();
  const noEnv = { SUPABASE_SERVICE_ROLE_KEY: 'svc-key' };

  const anonWake = await h.calls({ action: 'wake', source: 'h2h', match_id: MATCH_ID }, { token: null, env: noEnv });
  assert.equal(anonWake.status, 401);
  assert.equal(anonWake.data.error, 'AUTH_REQUIRED');

  // Public read-only status works for signed-out match viewers, without secrets/errors.
  const anonStatus = await h.calls({ action: 'status' }, { token: null, env: noEnv });
  assert.equal(anonStatus.status, 200);
  assert.equal(anonStatus.data.status.configured, false);
  assert.equal(anonStatus.data.status.last_error, null);
  assert.equal(anonStatus.data.status.pod_status, null);

  const status = await h.calls({ action: 'status' }, { token: 'tok-player1', env: noEnv });
  assert.equal(status.status, 200);
  assert.equal(status.data.status.configured, false);
  assert.equal(status.data.status.state, 'unconfigured');
  assert.equal(status.data.status.label, 'NOT CONFIGURED');

  const wake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1', env: noEnv },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.status.configured, false);
  assert.equal(wake.data.status.state, 'unconfigured');

  const tick = await h.calls({ action: 'tick' }, { token: 'svc-key', env: noEnv });
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'unconfigured');
  assert.equal(h.runpod.state.calls.length, 0);
});

test('blank RunPod key or pod id fails silently and uses AI_VISION_WORKER_URL directly', async () => {
  const h = setup();
  const direct = 'https://local-ngrok.example';
  const directHealth = `${direct}/healthz`;
  const seen = [];
  const env = {
    RUNPOD_API_KEY: 'rp_key_without_pod',
    RUNPOD_POD_ID: '',
    AI_VISION_WORKER_URL: `${direct}/vision/`,
  };
  const onlineFetch = async (input, init = {}) => {
    const url = String(input);
    seen.push(url);
    if (url === directHealth) return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    return h.runpod.fetchImpl(input, init);
  };
  const call = async (body, token, fetchImpl, now = T0) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await handleRunpodController(
      new Request(URL, { method: 'POST', headers, body: JSON.stringify(body) }),
      { supabase: h.supabase, fetch: fetchImpl, getEnv: (name) => env[name], now: () => now },
    );
    return { status: response.status, data: await response.json() };
  };

  const status = await call({ action: 'status' }, null, onlineFetch);
  assert.equal(status.status, 200);
  assert.equal(status.data.status.provider, 'direct');
  assert.equal(status.data.status.direct, true);
  assert.equal(status.data.status.configured, false);
  assert.equal(status.data.status.state, 'awake');
  assert.equal(status.data.status.label, 'AWAKE (DIRECT)');
  assert.equal(status.data.status.health_ok, true);
  assert.equal(status.data.status.hourly_cost_usd, 0);
  assert.deepEqual(seen, [directHealth]);
  assert.equal(h.runpod.state.calls.length, 0);

  // Health is cached briefly: repeat status and auto-wake at the same time do not refetch.
  const cached = await call({ action: 'status' }, null, onlineFetch);
  assert.equal(cached.data.status.state, 'awake');
  const wake = await call({ action: 'wake', source: 'h2h', match_id: MATCH_ID }, 'tok-player1', onlineFetch);
  assert.equal(wake.status, 200);
  assert.equal(wake.data.ok, true);
  assert.equal(wake.data.status.configured, false);
  assert.equal(wake.data.status.provider, 'direct');
  assert.equal(seen.length, 1);
  assert.equal(seen[0], directHealth);
  assert.equal(h.runpod.state.calls.length, 0);

  // Direct worker offline after the cache expires: clear offline state, still no RunPod API calls.
  const offlineFetch = async (input) => {
    assert.equal(String(input), directHealth);
    return new Response('', { status: 503 });
  };
  const offline = await call({ action: 'status' }, null, offlineFetch, T0 + 5000);
  assert.equal(offline.status, 200);
  assert.equal(offline.data.status.provider, 'direct');
  assert.equal(offline.data.status.state, 'offline');
  assert.equal(offline.data.status.label, 'DIRECT WORKER OFFLINE');
  assert.equal(offline.data.status.health_ok, false);
  assert.equal(h.runpod.state.calls.length, 0);
});

test('first authenticated call seeds the cron Vault URL/key once via service RPC', async () => {
  const h = setup();
  const first = await h.calls({ action: 'status' }, { token: 'tok-owner' });
  assert.equal(first.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const seed = h.supabase.calls.rpc.filter((c) => c.name === 'ai_worker_ensure_cron_secrets');
  assert.equal(seed.length, 1);
  assert.deepEqual(seed[0].args, {
    p_url: 'https://proj.supabase.co/functions/v1/runpod-controller',
    p_key: 'svc-key',
  });
  await h.calls({ action: 'status' }, { token: 'tok-owner' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.supabase.calls.rpc.filter((c) => c.name === 'ai_worker_ensure_cron_secrets').length, 1);
});

test('H2H participant wake calls RunPod startPod once and stays waking until health is 200 OK', async () => {
  const h = setup();
  assert.equal(h.row().observed_state, 'sleeping');

  const wake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.ok, true);
  assert.equal(wake.data.status.state, 'waking');
  assert.equal(wake.data.status.waking, true);
  assert.equal(wake.data.status.label, 'WAKING AI REFEREE (~15s)');
  assert.equal(wake.data.status.waking_label, 'Waking AI Referee (~15s)...');
  assert.equal(wake.data.status.configured, true);
  assert.equal(wake.data.status.hourly_cost_usd, null);
  assert.equal(wake.data.status.idle_since, new Date(T0).toISOString());
  assert.deepEqual(
    h.runpod.state.calls.filter((c) => c.type === 'action').map((c) => c.action),
    ['start'],
  );
  assert.equal(h.row().observed_state, 'waking');
  assert.equal(h.row().desired_state, 'awake');
  assert.equal(h.row().wake_source, 'h2h');
  assert.equal(h.row().wake_match_id, MATCH_ID);
  assert.equal(h.row().pod_status, 'STARTING');
  assert.equal(h.row().last_wake_at, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, new Date(T0).toISOString());
  // Every controller row write goes through the single patch helper with updated_at.
  const controllerUpdates = h.supabase.calls.updates.filter((update) => update.table === 'ai_worker_controller');
  assert.ok(controllerUpdates.length >= 2);
  for (const update of controllerUpdates) assert.equal(update.patch.updated_at, new Date(T0).toISOString());

  // A second wake while already WAKING within 30 seconds does not call RunPod at all.
  const callsBeforeDuplicate = h.runpod.state.calls.length;
  const wake2 = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake2.status, 200);
  assert.equal(wake2.data.status.state, 'waking');
  assert.equal(h.runpod.state.calls.length, callsBeforeDuplicate);
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 1);

  // Health check still failing -> badge stays Waking.
  h.setClock(T0 + 2000);
  const stillWaking = await h.calls({ action: 'status' }, { token: 'tok-player1' });
  assert.equal(stillWaking.status, 200);
  assert.equal(stillWaking.data.status.state, 'waking');
  assert.equal(stillWaking.data.status.health_ok, false);
  assert.equal(stillWaking.data.status.label, 'WAKING AI REFEREE (~15s)');
  assert.ok(h.runpod.state.calls.some((c) => c.type === 'health'));

  // Worker health check answers 200 OK -> badge clears to AWAKE.
  h.runpod.state.podStatus = 'RUNNING';
  h.runpod.state.healthCode = 200;
  h.setClock(T0 + 4000);
  const awake = await h.calls({ action: 'status' }, { token: 'tok-player1' });
  assert.equal(awake.status, 200);
  assert.equal(awake.data.status.state, 'awake');
  assert.equal(awake.data.status.awake, true);
  assert.equal(awake.data.status.health_ok, true);
  assert.equal(awake.data.status.label, 'AWAKE');
  assert.equal(awake.data.status.wake_requested_at, null);
  assert.equal(awake.data.status.last_health_ok_at, new Date(T0 + 4000).toISOString());
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 1);
});

test('wake endpoint enforces participant, Owner and match-state gates', async () => {
  const h = setup();

  const outsider = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-outsider' },
  );
  assert.equal(outsider.status, 403);
  assert.equal(outsider.data.error, 'NOT_PARTICIPANT');

  const hrSandbox = await h.calls({ action: 'wake', source: 'sandbox' }, { token: 'tok-hr' });
  assert.equal(hrSandbox.status, 403);

  const managerManual = await h.calls({ action: 'wake', source: 'manual' }, { token: 'tok-manager' });
  assert.equal(managerManual.status, 403);

  const playerSleep = await h.calls({ action: 'sleep' }, { token: 'tok-player1' });
  assert.equal(playerSleep.status, 403);

  const missing = await h.calls(
    { action: 'wake', source: 'h2h', match_id: 'aaaaaaaa-0000-4000-8000-000000000099' },
    { token: 'tok-player1' },
  );
  assert.equal(missing.status, 404);

  const finished = await h.calls(
    { action: 'wake', source: 'h2h', match_id: DONE_MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(finished.status, 409);
  assert.equal(finished.data.error, 'MATCH_FINISHED');
  assert.equal(h.runpod.state.calls.length, 0);

  // AI Stream Sandbox staff (Support/Manager/Owner) can auto-wake it; the first
  // allowed wake inspects the pod once and calls startPod once.
  const supportSandbox = await h.calls({ action: 'wake', source: 'sandbox' }, { token: 'tok-support' });
  assert.equal(supportSandbox.status, 200);
  assert.equal(supportSandbox.data.status.state, 'waking');
  assert.deepEqual(
    h.runpod.state.calls.filter((c) => c.type === 'action').map((c) => c.action),
    ['start'],
  );

  // Active staff may wake a match too.
  const staffWake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-support' },
  );
  assert.equal(staffWake.status, 200);
  assert.equal(staffWake.data.status.state, 'waking');
});

test('Owner manual Sleep stops the pod, shows SLEEPING ($0/hr), and audits both toggles', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 60000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      idle_since: new Date(T0 - 60000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });

  const sleep = await h.calls({ action: 'sleep' }, { token: 'tok-owner' });
  assert.equal(sleep.status, 200);
  assert.equal(sleep.data.status.state, 'sleeping');
  assert.equal(sleep.data.status.sleeping, true);
  assert.equal(sleep.data.status.label, 'SLEEPING ($0/hr)');
  assert.equal(sleep.data.status.hourly_cost_usd, 0);
  assert.equal(sleep.data.status.idle_since, null);
  assert.equal(sleep.data.status.pod_status, 'EXITED');
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length, 1);

  const audits = h.supabase.tables.staff_audit_logs;
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action_type, 'ai_worker.sleep');
  assert.equal(audits[0].actor_role, 'owner');
  assert.equal(audits[0].target_table, 'ai_worker_controller');
  assert.equal(audits[0].after_state.state, 'sleeping');
  assert.ok(audits[0].after_state.last_active_at !== undefined);
  assert.ok(audits[0].after_state.last_wake_at !== undefined);

  // Already sleeping manual Sleep does not call stopPod again.
  const sleepAgain = await h.calls({ action: 'sleep' }, { token: 'tok-owner' });
  assert.equal(sleepAgain.status, 200);
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length, 1);

  // Manual Wake starts the pod again, resets the grace timer, and audits.
  h.setClock(T0 + 30000);
  const wake = await h.calls({ action: 'wake', source: 'manual' }, { token: 'tok-owner' });
  assert.equal(wake.status, 200);
  assert.equal(wake.data.status.state, 'waking');
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length, 1);
  assert.equal(h.row().idle_since, new Date(T0 + 30000).toISOString());
  assert.ok(h.supabase.tables.staff_audit_logs.some((a) => a.action_type === 'ai_worker.wake' && a.actor_role === 'owner'));

  // Live Owner probe turns AWAKE only after pod RUNNING + health 200.
  h.runpod.state.podStatus = 'RUNNING';
  h.runpod.state.healthCode = 200;
  h.setClock(T0 + 45000);
  const probe = await h.calls({ action: 'status', probe: true }, { token: 'tok-owner' });
  assert.equal(probe.status, 200);
  assert.equal(probe.data.status.state, 'awake');
  assert.equal(probe.data.status.label, 'AWAKE');
  // Grace timer keeps counting from the Wake request (T0 + 30s), not from the probe.
  assert.equal(probe.data.status.idle_since, new Date(T0 + 30000).toISOString());
  assert.equal(probe.data.status.grace_seconds_remaining, 585);
  assert.equal(h.row().active_matches, 0);
});

test('2-minute tick: 10 consecutive idle minutes stop the pod once; active matches reset the grace timer', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3600000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      idle_since: null,
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  const stopCalls = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length;

  // Tick 0: active 0 -> grace timer starts now; no stop.
  const t0 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t0.status, 200);
  assert.equal(t0.data.tick.action, 'idle_wait');
  assert.equal(t0.data.tick.active_matches, 0);
  assert.equal(t0.data.status.state, 'awake');
  assert.equal(t0.data.status.idle_since, new Date(T0).toISOString());
  assert.equal(t0.data.status.grace_seconds_remaining, 600);
  assert.equal(stopCalls(), 0);

  // +5 min idle: still waiting.
  h.setClock(T0 + 5 * 60000);
  const t5 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t5.data.tick.action, 'idle_wait');
  assert.equal(t5.data.status.grace_seconds_remaining, 300);
  assert.equal(stopCalls(), 0);

  // An active settlement resets the consecutive idle timer.
  h.supabase.tables.match_settlements.push({ id: 'settle-1', status: 'LIVE' });
  h.setClock(T0 + 6 * 60000);
  const t6 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t6.data.tick.action, 'active_awake');
  assert.equal(t6.data.tick.active_matches, 1);
  assert.equal(t6.data.status.idle_since, null);
  assert.equal(stopCalls(), 0);

  // Still active in another active status -> timer stays cleared.
  h.supabase.tables.match_settlements[0].status = 'BLIND_SUBMISSION';
  h.setClock(T0 + 7 * 60000);
  const t7 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t7.data.tick.action, 'active_awake');
  assert.equal(t7.data.status.idle_since, null);

  // Match completes at +8 min -> the 10-minute idle clock restarts from zero.
  h.supabase.tables.match_settlements[0].status = 'COMPLETED';
  h.setClock(T0 + 8 * 60000);
  const t8 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t8.data.tick.action, 'idle_wait');
  assert.equal(t8.data.tick.active_matches, 0);
  assert.equal(t8.data.status.idle_since, new Date(T0 + 8 * 60000).toISOString());
  assert.equal(t8.data.status.grace_seconds_remaining, 600);
  assert.equal(stopCalls(), 0);

  // +17 min (9 idle min) -> not yet 10 consecutive minutes.
  h.setClock(T0 + 17 * 60000);
  const t17 = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(t17.data.tick.action, 'idle_wait');
  assert.equal(t17.data.status.grace_seconds_remaining, 60);
  assert.equal(stopCalls(), 0);

  // +18 min 1 s (10 min 1 s idle) -> stopPod, SLEEPING ($0/hr).
  h.setClock(T0 + 18 * 60000 + 1000);
  const stopped = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.data.tick.action, 'sleep');
  assert.equal(stopped.data.tick.transition, 'stopped');
  assert.equal(stopped.data.status.state, 'sleeping');
  assert.equal(stopped.data.status.label, 'SLEEPING ($0/hr)');
  assert.equal(stopped.data.status.hourly_cost_usd, 0);
  assert.equal(stopped.data.status.idle_since, null);
  assert.equal(stopCalls(), 1);
  assert.equal(h.row().pod_status, 'EXITED');

  // Next idle tick sees the pod already stopped and does not call stopPod again.
  h.setClock(T0 + 21 * 60000);
  const again = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(again.data.tick.action, 'already_sleeping');
  assert.equal(stopCalls(), 1);
});

test('cron tick accepts the service key in the apikey header used by pg_net', async () => {
  const h = setup();
  const req = new Request(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: 'svc-key' },
    body: JSON.stringify({ action: 'tick' }),
  });
  const response = await handleRunpodController(req, {
    supabase: h.supabase,
    fetch: h.runpod.fetchImpl,
    getEnv: (name) => ENV[name],
    now: () => T0,
  });
  const data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.tick.action, 'already_sleeping');
});

test('a wake request that arrives during an idle stop is started after the pod reaches EXITED', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'sleeping',
      observed_state: 'stopping',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 900000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      idle_since: new Date(T0 - 700000).toISOString(),
      wake_requested_at: null,
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });

  // Tick while RUNNING with observed stopping keeps waiting without calling stop/start again.
  const waiting = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(waiting.data.tick.action, 'stopping');
  assert.equal(waiting.data.status.state, 'stopping');
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);

  // A new H2H match arrives before the stop finishes; the wake stays pending.
  h.setClock(T0 + 2000);
  const wake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.status.state, 'stopping');
  assert.equal(h.row().wake_requested_at, new Date(T0 + 2000).toISOString());
  assert.equal(h.row().desired_state, 'awake');

  // Pod reaches EXITED; the next tick starts it even though zero settlements are active yet.
  h.runpod.state.podStatus = 'EXITED';
  h.setClock(T0 + 4000);
  const started = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(started.data.tick.action, 'wake');
  assert.equal(started.data.tick.transition, 'started_after_stop');
  assert.equal(started.data.status.state, 'waking');
  assert.equal(started.data.status.idle_since, new Date(T0 + 4000).toISOString());
  assert.deepEqual(
    h.runpod.state.calls.filter((c) => c.type === 'action').map((c) => c.action),
    ['start'],
  );
});

test('tick wakes a stopped pod when active matches exist, and counts all six active statuses', async () => {
  const h = setup({
    settlements: [
      { id: 's1', status: 'PRE_MATCH' },
      { id: 's2', status: 'LIVE' },
      { id: 's3', status: 'BLIND_SUBMISSION' },
      { id: 's4', status: 'AI_AUTO_SETTLED_GRACE' },
      { id: 's5', status: 'OVERTIME_REPLAY' },
      { id: 's6', status: 'TIEBREAKER_DAMAGE' },
      { id: 's7', status: 'COMPLETED' },
      { id: 's8', status: 'DISPUTED' },
    ],
  });
  assert.equal(h.row().observed_state, 'sleeping');

  const forkTick = await h.calls({ action: 'tick' }, { token: 'tok-owner' });
  assert.equal(forkTick.status, 403);

  const tick = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'wake');
  assert.equal(tick.data.tick.transition, 'started');
  assert.equal(tick.data.tick.active_matches, 6);
  assert.equal(tick.data.status.state, 'waking');
  assert.equal(tick.data.status.active_matches, 6);
  assert.equal(tick.data.status.idle_since, null);
  assert.deepEqual(
    h.runpod.state.calls.filter((c) => c.type === 'action').map((c) => c.action),
    ['start'],
  );

  // Health still fails -> remains waking, never sleeps while active matches exist.
  h.runpod.state.podStatus = 'RUNNING';
  h.runpod.state.healthCode = 503;
  h.setClock(T0 + 30 * 60000);
  const waking = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(waking.data.tick.action, 'already_waking');
  assert.equal(waking.data.status.state, 'waking');
  assert.equal(waking.data.status.active_matches, 6);

  // Health turns 200 -> AWAKE with active matches holding the worker awake.
  h.runpod.state.healthCode = 200;
  h.setClock(T0 + 31 * 60000);
  const awake = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(awake.data.tick.action, 'active_awake');
  assert.equal(awake.data.status.state, 'awake');
  assert.equal(awake.data.status.health_ok, true);
  assert.equal(awake.data.status.idle_since, null);
  assert.equal(awake.data.status.active_matches, 6);
});

test('tick prewarms a scheduled tournament 2 minutes before Round 1 and restarts the idle timer', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3600000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      idle_since: new Date(T0 - 300000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  h.supabase.tables.tournaments.push(
    { id: 't-soon', status: 'scheduled', starts_at: new Date(T0 + 90_000).toISOString() },
    { id: 't-far', status: 'scheduled', starts_at: new Date(T0 + 3600000).toISOString() },
    { id: 't-underfilled', status: 'scheduled', starts_at: new Date(T0 + 30_000).toISOString() },
  );
  h.supabase.tables.tournament_registrations.push(
    { id: 'r1', tournament_id: 't-soon' },
    { id: 'r2', tournament_id: 't-soon' },
    { id: 'r3', tournament_id: 't-far' },
    { id: 'r4', tournament_id: 't-far' },
    { id: 'r5', tournament_id: 't-underfilled' },
  );
  const actions = (name) =>
    h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === name).length;

  // Awake with only 5 idle minutes left: prewarm resets the timer to now and never calls stop.
  const prewarm = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(prewarm.status, 200);
  assert.equal(prewarm.data.tick.action, 'tournament_prewarm');
  assert.equal(prewarm.data.status.state, 'awake');
  assert.equal(prewarm.data.status.idle_since, new Date(T0).toISOString());
  assert.equal(h.row().wake_source, 'tournament');
  assert.equal(h.row().wake_tournament_id, 't-soon');
  assert.equal(actions('start'), 0);
  assert.equal(actions('stop'), 0);

  // Next 2-minute tick is still inside the start window and refreshes the grace timer.
  h.setClock(T0 + 120_000);
  const again = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(again.data.tick.action, 'tournament_prewarm');
  assert.equal(again.data.status.idle_since, new Date(T0 + 120_000).toISOString());
  assert.equal(actions('start'), 0);

  // 10 idle minutes after the last prewarm (and past the start window) -> stopPod once.
  h.setClock(T0 + 721_000);
  const stopped = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(stopped.data.tick.action, 'sleep');
  assert.equal(stopped.data.status.state, 'sleeping');
  assert.equal(stopped.data.status.label, 'SLEEPING ($0/hr)');
  assert.equal(actions('stop'), 1);
});

test('concurrent wake triggers use the atomic single-flight claim and call startPod once', async () => {
  const h = setup();
  let podReads = 0;
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const concurrentFetch = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods/${POD_ID}` && method === 'GET') {
      podReads += 1;
      if (podReads === 2) releaseGate();
      await gate;
    }
    return h.runpod.fetchImpl(input, init);
  };
  const wake = () => {
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer tok-player1' };
    const req = new Request(URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'wake', source: 'h2h', match_id: MATCH_ID }),
    });
    return handleRunpodController(req, {
      supabase: h.supabase,
      fetch: concurrentFetch,
      getEnv: (name) => ENV[name],
      now: () => T0,
    }).then(async (response) => ({ status: response.status, data: await response.json() }));
  };

  const [first, second] = await Promise.all([wake(), wake()]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(podReads, 2);
  const starts = h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start');
  assert.equal(starts.length, 1);
  assert.equal(h.row().observed_state, 'waking');
  assert.equal(h.row().last_wake_at, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, new Date(T0).toISOString());
  assert.ok(h.supabase.calls.updates.some((update) =>
    update.table === 'ai_worker_controller' &&
    update.patch.observed_state === 'waking' &&
    update.filters.some((filter) => filter.type === 'in' && filter.col === 'observed_state')
  ));
});

test('stale AWAKE and WAKING rows cannot double-start under concurrent wakes', async () => {
  for (const staleState of ['awake', 'waking']) {
    const staleAt = new Date(T0 - 60_000).toISOString();
    const h = setup({
      rowOverrides:
        staleState === 'awake'
          ? {
              desired_state: 'awake',
              observed_state: 'awake',
              pod_status: 'RUNNING',
              awake_since: staleAt,
              sleeping_since: null,
              last_health_ok_at: staleAt,
              last_active_at: staleAt,
              idle_since: staleAt,
            }
          : {
              desired_state: 'awake',
              observed_state: 'waking',
              pod_status: 'STARTING',
              wake_requested_at: staleAt,
              wake_source: 'h2h',
              wake_match_id: MATCH_ID,
              last_wake_at: staleAt,
              last_active_at: staleAt,
              sleeping_since: null,
              idle_since: staleAt,
            },
      runpod: fakeRunpod({ podStatus: 'EXITED', healthCode: 503 }),
    });
    let podReads = 0;
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const staleFetch = async (input, init = {}) => {
      const url = String(input);
      const method = String(init.method ?? 'GET').toUpperCase();
      if (url === `${API}/pods/${POD_ID}` && method === 'GET') {
        podReads += 1;
        const readOrder = podReads;
        // Capture EXITED before either request can call startPod, then delay the second reader.
        const response = await h.runpod.fetchImpl(input, init);
        if (podReads === 2) releaseGate();
        await gate;
        if (readOrder === 2) await new Promise((resolve) => setTimeout(resolve, 25));
        return response;
      }
      return h.runpod.fetchImpl(input, init);
    };
    const wake = () => {
      const req = new Request(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-player1' },
        body: JSON.stringify({ action: 'wake', source: 'h2h', match_id: MATCH_ID }),
      });
      return handleRunpodController(req, {
        supabase: h.supabase,
        fetch: staleFetch,
        getEnv: (name) => ENV[name],
        now: () => T0,
      }).then(async (response) => ({ status: response.status, data: await response.json() }));
    };

    const [first, second] = await Promise.all([wake(), wake()]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(podReads, 2);
    assert.equal(
      h.runpod.state.calls.filter((call) => call.type === 'action' && call.action === 'start').length,
      1,
      `${staleState} stale row must call startPod once`,
    );
    assert.equal(h.row().observed_state, 'waking');
    assert.equal(h.row().last_wake_at, new Date(T0).toISOString());
    assert.equal(h.row().last_active_at, new Date(T0).toISOString());
    // The stale reset is a guarded compare-and-set, never an unguarded overwrite.
    const resets = h.supabase.calls.updates.filter(
      (update) =>
        update.table === 'ai_worker_controller' &&
        update.patch.observed_state === 'unknown' &&
        update.filters.some((filter) => filter.type === 'eq' && filter.col === 'observed_state'),
    );
    assert.ok(resets.length >= 1);
    assert.equal(
      h.supabase.calls.updates.filter(
        (update) =>
          update.table === 'ai_worker_controller' &&
          update.patch.observed_state === 'unknown' &&
          !update.filters.some((filter) => filter.type === 'eq' && filter.col === 'observed_state'),
      ).length,
      0,
    );
  }
});

test('tick consumes a Staff Console launch_wake_pending row and triggers ensurePodAwake once', async () => {
  const h = setup();
  h.supabase.tables.tournament_wake_schedules.push({
    tournament_id: 't-launch-local',
    starts_at: new Date(T0 - 60_000).toISOString(),
    status: 'live',
    entrant_count: 4,
    launch_wake_pending: true,
    expires_at: new Date(T0 + 120_000).toISOString(),
  });
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;

  const launch = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(launch.status, 200);
  assert.equal(launch.data.tick.action, 'wake');
  assert.equal(launch.data.tick.transition, 'tournament_launch');
  assert.equal(launch.data.status.state, 'waking');
  assert.equal(h.row().wake_source, 'tournament');
  assert.equal(h.row().wake_tournament_id, 't-launch-local');
  assert.equal(starts(), 1);
  assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, false);

  const second = await h.calls({ action: 'tick' }, { token: 'svc-key', now: T0 + 60_000 });
  assert.equal(second.status, 200);
  assert.equal(starts(), 1);
});

test('tick ignores an expired Staff Console launch_wake_pending row', async () => {
  const h = setup();
  h.supabase.tables.tournament_wake_schedules.push({
    tournament_id: 't-launch-expired',
    starts_at: new Date(T0 - 60_000).toISOString(),
    status: 'live',
    entrant_count: 4,
    launch_wake_pending: true,
    expires_at: new Date(T0 - 1).toISOString(),
  });
  const tick = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'already_sleeping');
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);
  assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, true);
});

test('idle stop in flight preserves a concurrent wake and starts the pod on the next tick', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3_600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      last_active_at: new Date(T0 - 1000).toISOString(),
      idle_since: new Date(T0 - 700_000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  let releaseStop;
  const stopGate = new Promise((resolve) => {
    releaseStop = resolve;
  });
  let markStopEntered;
  const stopEntered = new Promise((resolve) => {
    markStopEntered = resolve;
  });
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods/${POD_ID}/action` && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      if (body.action === 'stop') {
        markStopEntered();
        await stopGate;
      }
    }
    return h.runpod.fetchImpl(input, init);
  };
  const stops = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length;
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;

  const tickPromise = invokeWithFetch(h, fetchImpl, { action: 'tick' }, { token: 'svc-key' });
  await stopEntered;
  // Row is now claimed as STOPPING; the pod is still RUNNING while stopPod is in flight.
  const wake = await invokeWithFetch(
    h,
    fetchImpl,
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.status.state, 'stopping');
  releaseStop();
  const tick = await tickPromise;
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'sleep');
  assert.equal(tick.data.tick.transition, 'stopped');
  assert.equal(stops(), 1);
  assert.equal(starts(), 0);
  // The wake request survives the stop as pending metadata instead of being cleared.
  assert.equal(h.row().observed_state, 'sleeping');
  assert.equal(h.row().desired_state, 'awake');
  assert.equal(h.row().wake_source, 'h2h');
  assert.equal(h.row().wake_match_id, MATCH_ID);
  assert.ok(h.row().wake_requested_at);

  const resumed = await invokeWithFetch(h, fetchImpl, { action: 'tick' }, { token: 'svc-key', now: T0 + 1000 });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.tick.action, 'wake');
  assert.equal(resumed.data.tick.transition, 'started_after_stop');
  assert.equal(resumed.data.status.state, 'waking');
  assert.equal(starts(), 1);
  assert.equal(h.row().wake_source, 'h2h');
  assert.equal(h.row().wake_match_id, MATCH_ID);
});

test('a concurrent wake cancels an idle stop before stopPod is called', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3_600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 700_000).toISOString(),
      last_active_at: new Date(T0 - 700_000).toISOString(),
      idle_since: new Date(T0 - 700_000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  let intercepted = false;
  let wakeResult;
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (!intercepted && url === `${API}/pods/${POD_ID}` && method === 'GET') {
      intercepted = true;
      const response = await h.runpod.fetchImpl(input, init);
      wakeResult = await invokeWithFetch(
        h,
        fetchImpl,
        { action: 'wake', source: 'h2h', match_id: MATCH_ID },
        { token: 'tok-player1' },
      );
      return response;
    }
    return h.runpod.fetchImpl(input, init);
  };
  const stops = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'stop').length;

  const tick = await invokeWithFetch(h, fetchImpl, { action: 'tick' }, { token: 'svc-key' });
  assert.equal(wakeResult.status, 200);
  assert.equal(wakeResult.data.status.state, 'awake');
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'sleep_failed');
  assert.match(tick.data.tick.error, /cancelled by a concurrent update/);
  assert.equal(stops(), 0);
  assert.equal(h.row().observed_state, 'awake');
  assert.equal(h.row().idle_since, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, new Date(T0).toISOString());
});

test('stopPod failure restores the awake state and records the error', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3_600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 700_000).toISOString(),
      last_active_at: new Date(T0 - 700_000).toISOString(),
      idle_since: new Date(T0 - 700_000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  let stopAttempts = 0;
  const makeFailingFetch = (runpod) => async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods/${POD_ID}/action` && method === 'POST') {
      stopAttempts += 1;
      return new Response(JSON.stringify({ message: 'stop failed' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return runpod.fetchImpl(input, init);
  };

  const tick = await invokeWithFetch(h, makeFailingFetch(h.runpod), { action: 'tick' }, { token: 'svc-key' });
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'sleep_failed');
  assert.match(tick.data.tick.error, /HTTP 500/);
  assert.equal(stopAttempts, 1);
  assert.equal(h.row().observed_state, 'awake');
  assert.equal(h.row().desired_state, 'awake');
  assert.equal(h.row().wake_requested_at, null);
  assert.match(h.row().last_error, /HTTP 500/);
  assert.equal(h.row().last_health_ok_at, new Date(T0).toISOString());

  const h2 = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3_600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
      idle_since: new Date(T0 - 700_000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });
  const manual = await invokeWithFetch(h2, makeFailingFetch(h2.runpod), { action: 'sleep' }, { token: 'tok-owner' });
  assert.equal(manual.status, 502);
  assert.equal(stopAttempts, 2);
  assert.equal(manual.data.error, 'RUNPOD_ACTION_FAILED');
  assert.equal(h2.row().observed_state, 'awake');
  assert.match(h2.row().last_error, /HTTP 500/);
  assert.equal(h2.supabase.tables.staff_audit_logs.length, 1);
  assert.equal(h2.supabase.tables.staff_audit_logs[0].action_type, 'ai_worker.sleep');
  assert.equal(h2.supabase.tables.staff_audit_logs[0].after_state.state, 'awake');
});

test('startPod failure rolls the claimed wake back to sleeping and reports the error', async () => {
  const h = setup();
  const calls = [];
  const failingFetch = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods/${POD_ID}/action` && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      calls.push(body.action);
      if (body.action === 'start') {
        return new Response(JSON.stringify({ detail: 'start rejected' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }
    return h.runpod.fetchImpl(input, init);
  };

  const wake = await invokeWithFetch(
    h,
    failingFetch,
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.ok, false);
  assert.match(wake.data.message, /HTTP 500/);
  assert.deepEqual(calls, ['start']);
  assert.equal(h.row().observed_state, 'sleeping');
  assert.equal(h.row().desired_state, 'sleeping');
  assert.equal(h.row().wake_requested_at, null);
  assert.match(h.row().last_error, /HTTP 500/);
  assert.equal(h.row().last_wake_at, new Date(T0).toISOString());
});

test('wake claim exhaustion returns a conflict without calling startPod', async () => {
  const h = setup();
  let claimAttempts = 0;
  h.supabase.hooks.beforeUpdate = (table, filters) => {
    if (
      table === 'ai_worker_controller' &&
      filters.some((filter) => filter.type === 'in' && filter.col === 'observed_state')
    ) {
      claimAttempts += 1;
      h.row().observed_state = 'awake';
      h.row().last_wake_at = null;
      h.row().last_active_at = null;
    }
  };

  const wake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.ok, false);
  assert.match(wake.data.message, /conflicted with a concurrent update/);
  assert.equal(claimAttempts, 3);
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length, 0);
});

test('a failed launch wake flag clear retries on the next tick without a second startPod', async () => {
  const h = setup();
  h.supabase.tables.tournament_wake_schedules.push({
    tournament_id: 't-launch-clear-fail',
    starts_at: new Date(T0 - 60_000).toISOString(),
    status: 'live',
    entrant_count: 4,
    launch_wake_pending: true,
    expires_at: new Date(T0 + 120_000).toISOString(),
  });
  h.supabase.failures['tournament_wake_schedules.update'] = {
    times: 1,
    message: 'temporary write failure',
  };
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;

  const first = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(first.status, 200);
  assert.equal(first.data.tick.action, 'wake');
  assert.equal(first.data.tick.transition, 'tournament_launch');
  assert.equal(starts(), 1);
  assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, true);

  const second = await h.calls({ action: 'tick' }, { token: 'svc-key', now: T0 + 1000 });
  assert.equal(second.status, 200);
  assert.equal(second.data.tick.action, 'already_waking');
  assert.equal(second.data.tick.transition, 'tournament_launch');
  assert.equal(starts(), 1);
  assert.equal(h.supabase.tables.tournament_wake_schedules[0].launch_wake_pending, false);
});

test('passive status probes and idle ticks do not change last_active_at', async () => {
  const idleAt = new Date(T0 - 300_000).toISOString();
  const oldActiveAt = new Date(T0 - 600_000).toISOString();
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 3_600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: oldActiveAt,
      last_active_at: oldActiveAt,
      idle_since: idleAt,
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });

  const probe = await h.calls({ action: 'status', probe: true }, { token: 'tok-owner' });
  assert.equal(probe.status, 200);
  assert.equal(probe.data.status.state, 'awake');
  assert.equal(h.row().last_health_ok_at, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, oldActiveAt);

  h.setClock(T0 + 1000);
  const tick = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(tick.status, 200);
  assert.equal(tick.data.tick.action, 'idle_wait');
  assert.equal(h.row().last_health_ok_at, new Date(T0 + 1000).toISOString());
  assert.equal(h.row().last_active_at, oldActiveAt);

  // The recent health check still satisfies the 30-second awake lock; the wake trigger itself updates last_active_at.
  h.setClock(T0 + 2000);
  const wake = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(wake.status, 200);
  assert.equal(wake.data.status.state, 'awake');
  assert.equal(h.runpod.state.calls.filter((c) => c.type === 'action').length, 0);
  assert.equal(h.row().last_active_at, new Date(T0 + 2000).toISOString());
});

test('awake row inside 30 seconds ignores duplicate wake without RunPod requests; older awake rows probe normally', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 600_000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 5000).toISOString(),
      last_active_at: new Date(T0 - 5000).toISOString(),
      idle_since: new Date(T0 - 500_000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });

  const duplicate = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(duplicate.status, 200);
  assert.equal(duplicate.data.status.state, 'awake');
  assert.equal(h.runpod.state.calls.length, 0);
  assert.equal(h.row().idle_since, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, new Date(T0).toISOString());

  // After 30 seconds the duplicate guard expires; it probes pod/health but never startPods an awake pod.
  h.setClock(T0 + 31_000);
  const older = await h.calls(
    { action: 'wake', source: 'h2h', match_id: MATCH_ID },
    { token: 'tok-player1' },
  );
  assert.equal(older.status, 200);
  assert.equal(older.data.status.state, 'awake');
  assert.ok(h.runpod.state.calls.some((call) => call.type === 'getPod'));
  assert.equal(h.runpod.state.calls.filter((call) => call.type === 'action' && call.action === 'start').length, 0);
});

test('tick ignores expired Staff Console schedule rows and prewarms the live mirror row', async () => {
  const h = setup();
  h.supabase.tables.tournament_wake_schedules.push(
    {
      tournament_id: 't-staff-expired',
      starts_at: new Date(T0 + 30_000).toISOString(),
      status: 'scheduled',
      entrant_count: 4,
      launch_wake_pending: false,
      expires_at: new Date(T0 - 60_000).toISOString(),
    },
    {
      tournament_id: 't-staff-local',
    starts_at: new Date(T0 + 120_000).toISOString(),
    status: 'scheduled',
    entrant_count: 4,
    launch_wake_pending: false,
    expires_at: new Date(T0 + 10 * 60_000).toISOString(),
  });
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;

  // Well before the 2-minute window: the mirror row stays scheduled and the pod stays asleep.
  const early = await h.calls({ action: 'tick' }, { token: 'svc-key', now: T0 - 60_000 });
  assert.equal(early.data.tick.action, 'already_sleeping');
  assert.equal(starts(), 0);

  // At exactly 2 minutes before scheduled_start_time, the backend cron wakes the pod once.
  const prewarm = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(prewarm.status, 200);
  assert.equal(prewarm.data.tick.action, 'wake');
  assert.equal(prewarm.data.tick.transition, 'tournament_prewarm');
  assert.equal(prewarm.data.status.state, 'waking');
  assert.equal(h.row().wake_source, 'tournament');
  assert.equal(h.row().wake_tournament_id, 't-staff-local');
  assert.equal(h.row().last_wake_at, new Date(T0).toISOString());
  assert.equal(h.row().last_active_at, new Date(T0).toISOString());
  assert.equal(starts(), 1);

  // Next tick while still STARTING does not startPod again.
  const second = await h.calls({ action: 'tick' }, { token: 'svc-key', now: T0 + 60_000 });
  assert.equal(second.data.tick.action, 'already_waking');
  assert.equal(second.data.tick.transition, 'tournament_prewarm');
  assert.equal(starts(), 1);
});

test('tick starts a stopped pod for Round 1 prewarm and does not start it twice while waking', async () => {
  const h = setup();
  h.supabase.tables.tournaments.push({
    id: 't-now',
    status: 'scheduled',
    starts_at: new Date(T0 + 60_000).toISOString(),
  });
  h.supabase.tables.tournament_registrations.push(
    { id: 'r1', tournament_id: 't-now' },
    { id: 'r2', tournament_id: 't-now' },
  );
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;

  const wake = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(wake.status, 200);
  assert.equal(wake.data.tick.action, 'wake');
  assert.equal(wake.data.tick.transition, 'tournament_prewarm');
  assert.equal(wake.data.status.state, 'waking');
  assert.equal(wake.data.status.idle_since, new Date(T0).toISOString());
  assert.equal(h.row().wake_source, 'tournament');
  assert.equal(h.row().wake_tournament_id, 't-now');
  assert.equal(starts(), 1);

  // Still STARTING on the next 2-minute tick: stay waking, never call startPod again.
  h.setClock(T0 + 120_000);
  const second = await h.calls({ action: 'tick' }, { token: 'svc-key' });
  assert.equal(second.data.tick.action, 'already_waking');
  assert.equal(second.data.tick.transition, 'tournament_prewarm');
  assert.equal(second.data.status.state, 'waking');
  assert.equal(starts(), 1);
});

test('tournament wake is Owner/service or a player inside the Round 1 start window', async () => {
  const h = setup();
  const soon = 'tttttttt-0000-4000-8000-000000000001';
  const later = 'tttttttt-0000-4000-8000-000000000002';
  const live = 'tttttttt-0000-4000-8000-000000000003';
  const done = 'tttttttt-0000-4000-8000-000000000004';
  const cancelled = 'tttttttt-0000-4000-8000-000000000005';
  h.supabase.tables.tournaments.push(
    { id: soon, status: 'scheduled', starts_at: new Date(T0 + 60_000).toISOString() },
    { id: later, status: 'scheduled', starts_at: new Date(T0 + 3_600_000).toISOString() },
    { id: live, status: 'live', starts_at: new Date(T0).toISOString() },
    { id: done, status: 'completed', starts_at: new Date(T0 - 60_000).toISOString() },
    { id: cancelled, status: 'cancelled', starts_at: new Date(T0 + 60_000).toISOString() },
  );
  const starts = () => h.runpod.state.calls.filter((c) => c.type === 'action' && c.action === 'start').length;
  const wake = (tournamentId, token) =>
    h.calls({ action: 'wake', source: 'tournament', ...(tournamentId ? { tournament_id: tournamentId } : {}) }, { token });

  assert.equal((await wake(soon, null)).status, 401);
  const missingId = await wake(null, 'tok-player1');
  assert.equal(missingId.status, 400);
  assert.equal(missingId.data.error, 'INVALID_TOURNAMENT');
  const missing = await wake('tttttttt-0000-4000-8000-000000000099', 'tok-player1');
  assert.equal(missing.status, 404);
  assert.equal(missing.data.error, 'TOURNAMENT_NOT_FOUND');
  const notStarting = await wake(later, 'tok-player1');
  assert.equal(notStarting.status, 409);
  assert.equal(notStarting.data.error, 'TOURNAMENT_NOT_STARTING');
  const finished = await wake(done, 'tok-player1');
  assert.equal(finished.status, 409);
  assert.equal(finished.data.error, 'TOURNAMENT_FINISHED');
  const cancelledWake = await wake(cancelled, 'tok-player1');
  assert.equal(cancelledWake.status, 409);
  assert.equal(cancelledWake.data.error, 'TOURNAMENT_FINISHED');
  assert.equal(starts(), 0);

  // A player may wake a just-launched (live) tournament inside the Round 1 window.
  const launched = await wake(live, 'tok-player1');
  assert.equal(launched.status, 200);
  assert.equal(launched.data.status.state, 'waking');
  assert.equal(h.row().wake_source, 'tournament');
  assert.equal(h.row().wake_tournament_id, live);
  assert.equal(starts(), 1);

  // A prewarm ping for a scheduled tournament inside the 2-minute window is accepted.
  const prewarm = await wake(soon, 'tok-player2');
  assert.equal(prewarm.status, 200);
  assert.equal(prewarm.data.status.state, 'waking');
  assert.equal(h.row().wake_tournament_id, soon);
  assert.equal(starts(), 1);

  // Manager (tournaments.manage) and Owner may wake for any tournament.
  const manager = await wake(later, 'tok-manager');
  assert.equal(manager.status, 200);
  assert.equal(starts(), 1);
  const owner = await wake(later, 'tok-owner');
  assert.equal(owner.status, 200);
  assert.equal(starts(), 1);
});

test('scheduled tournament creation never wakes RunPod; launch and Round 1 prewarm do', () => {
  const admin = readFileSync(new globalThis.URL('../supabase/functions/admin-tournaments/index.ts', import.meta.url), 'utf8');
  const createBlock = admin.slice(
    admin.indexOf('/* ------------------------------ CREATE'),
    admin.indexOf('/* ------------------------- LAUNCH'),
  );
  const launchBlock = admin.slice(admin.indexOf('/* ------------------------- LAUNCH'));
  assert.equal(createBlock.includes('wakeAiWorkerForTournamentLaunch'), false);
  assert.ok(launchBlock.includes('wakeAiWorkerForTournamentLaunch(supabase, String(id))'));

  const app = readFileSync(new globalThis.URL('../src/context/AppContext.tsx', import.meta.url), 'utf8');
  assert.ok(app.includes("if (result.ok && action === 'launch') pingTournamentAiWorker(id, true)"));
  assert.ok(app.includes("if (event.type === 'tournament_auto_started') {"));
  assert.ok(app.includes("pingTournamentAiWorker(event.tournamentId);"));
  assert.equal(app.includes("pingTournamentAiWorker(event.tournamentId, true)"), false);
  assert.ok(app.includes('now - last < 180_000'));
  assert.ok(app.includes('untilStart > 0 && untilStart <= 120_000'));
  assert.ok(app.includes('syncTournamentSchedule(tournament)'));
  assert.ok(app.includes('createTournamentScheduleMirror'));
  assert.ok(app.includes('tournamentScheduleMirrorRef.current.sync(tournament)'));
  const createCallback = app.slice(
    app.indexOf('const createTournament = useCallback('),
    app.indexOf('const setTournamentStatus = useCallback('),
  );
  assert.equal(createCallback.includes('pingTournamentAiWorker'), false);
});

test('tick is server-only and the Owner probe cannot be abused by players', async () => {
  const h = setup({
    rowOverrides: {
      desired_state: 'awake',
      observed_state: 'awake',
      pod_status: 'RUNNING',
      awake_since: new Date(T0 - 1000).toISOString(),
      sleeping_since: null,
      last_health_ok_at: new Date(T0 - 1000).toISOString(),
    },
    runpod: fakeRunpod({ podStatus: 'RUNNING', healthCode: 200 }),
  });

  const anonTick = await h.calls({ action: 'tick' }, { token: null });
  assert.equal(anonTick.status, 401);
  const supportTick = await h.calls({ action: 'tick' }, { token: 'tok-support' });
  assert.equal(supportTick.status, 403);
  const playerTick = await h.calls({ action: 'tick' }, { token: 'tok-player1' });
  assert.equal(playerTick.status, 403);
  const badAction = await h.calls({ action: 'destroy' }, { token: 'tok-owner' });
  assert.equal(badAction.status, 400);

  // probe:true from a player returns cached state without calling RunPod.
  const before = h.runpod.state.calls.length;
  const playerProbe = await h.calls({ action: 'status', probe: true }, { token: 'tok-player1' });
  assert.equal(playerProbe.status, 200);
  assert.equal(playerProbe.data.status.state, 'awake');
  assert.equal(h.runpod.state.calls.length, before);

  // Owner probe refreshes from RunPod + health check.
  const ownerProbe = await h.calls({ action: 'status', probe: true }, { token: 'tok-owner' });
  assert.equal(ownerProbe.status, 200);
  assert.equal(ownerProbe.data.status.state, 'awake');
  assert.ok(h.runpod.state.calls.length > before);
});
