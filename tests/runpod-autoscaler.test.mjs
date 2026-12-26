import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanupStaleMatchRoutes,
  readRunpodConfig,
  reconcileWorkerPods,
} from '../supabase/functions/_shared/runpodController.ts';
import { createFakeSupabase } from './helpers/fake-supabase.mjs';

const API = 'https://api.runpod.io/v2';
const POD_ID = 'pod_primary';
const HEALTH = `https://${POD_ID}-8000.proxy.runpod.net/healthz`;
const T0 = Date.parse('2026-12-26T12:00:00.000Z');

function controllerRow(overrides = {}) {
  return {
    id: true,
    desired_state: 'awake',
    observed_state: 'awake',
    pod_status: 'RUNNING',
    wake_requested_at: null,
    wake_source: null,
    wake_match_id: null,
    wake_tournament_id: null,
    active_matches: 0,
    idle_since: null,
    awake_since: '2026-12-26T11:00:00.000Z',
    sleeping_since: null,
    last_wake_at: null,
    last_active_at: null,
    last_sleep_at: null,
    last_health_ok_at: '2026-12-26T11:00:00.000Z',
    last_checked_at: null,
    last_error: null,
    updated_at: '2026-12-26T11:00:00.000Z',
    ...overrides,
  };
}

function baseConfig(overrides = {}) {
  return {
    apiKey: 'rp_test_key',
    podId: POD_ID,
    apiBaseUrl: API,
    healthUrl: HEALTH,
    workerSecret: 'worker-secret',
    workerPort: '8000',
    matchesPerPod: 4,
    maxPods: 4,
    containerDiskGb: 15,
    volumeDiskGb: 0,
    podTemplateId: 'tpl_worker',
    ...overrides,
  };
}

function fakeFetch({ healthOk = false } = {}) {
  const state = { healthOk, created: [], stopped: [], health: [], createdSeq: 0 };
  const reply = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetchImpl = async (input, init = {}) => {
    const url = String(input);
    const method = String(init.method ?? 'GET').toUpperCase();
    if (url === `${API}/pods` && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      state.created.push(body);
      state.createdSeq += 1;
      return reply({ id: `pod_extra_${state.createdSeq}`, status: 'STARTING' });
    }
    const actionMatch = url.match(new RegExp(`^${API.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/pods/([^/]+)/action$`));
    if (actionMatch && method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      state.stopped.push({ podId: actionMatch[1], action: body.action });
      return reply({ id: actionMatch[1], status: 'EXITED' });
    }
    if (url.endsWith('/healthz') && method === 'GET') {
      state.health.push(url);
      return new Response('{}', { status: state.healthOk ? 200 : 503, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };
  return { state, fetchImpl };
}

test('RunPod config uses 4 matches/pod, 15 GB container disk, 0 GB volume disk and max pods', () => {
  const env = {
    RUNPOD_API_KEY: 'rp_test_key',
    RUNPOD_POD_ID: POD_ID,
    RUNPOD_MAX_PODS: '3',
    RUNPOD_POD_TEMPLATE_ID: 'tpl_worker',
    RUNPOD_GPU_TYPE_IDS: 'gpu_a, gpu_b',
  };
  const cfg = readRunpodConfig((name) => env[name]);
  assert.equal(cfg.matchesPerPod, 4);
  assert.equal(cfg.maxPods, 3);
  assert.equal(cfg.containerDiskGb, 15);
  assert.equal(cfg.volumeDiskGb, 0);
  assert.equal(cfg.podTemplateId, 'tpl_worker');
  assert.deepEqual(cfg.gpuTypeIds, ['gpu_a', 'gpu_b']);

  const noTemplate = readRunpodConfig((name) =>
    name === 'RUNPOD_API_KEY' ? 'rp_test_key' : name === 'RUNPOD_POD_ID' ? POD_ID : undefined,
  );
  assert.equal(noTemplate.matchesPerPod, 4);
  assert.equal(noTemplate.containerDiskGb, 15);
  assert.equal(noTemplate.volumeDiskGb, 0);
  assert.equal(noTemplate.podTemplateId, undefined);
  assert.equal(noTemplate.maxPods, 4);
});

test('autoscaler scales out one extra pod per 4 matches with 15 GB container and 0 GB volume disk', async () => {
  const row = controllerRow({ observed_state: 'sleeping', desired_state: 'sleeping', active_matches: 9 });
  const supabase = createFakeSupabase({
    tables: { ai_worker_controller: [row], ai_worker_pods: [] },
  });
  const cfg = baseConfig();
  const runpod = fakeFetch();
  const summary = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 9, row);

  assert.equal(summary.desiredPods, 3); // ceil(9 / 4) = 3 pods including the primary
  assert.equal(runpod.state.created.length, 2);
  for (const body of runpod.state.created) {
    assert.equal(body.templateId, 'tpl_worker');
    assert.equal(body.containerDiskInGb, 15);
    assert.equal(body.volumeInGb, 0);
    assert.equal(body.env.MAX_CONCURRENT_MATCHES, '4');
    assert.equal(body.env.AI_WORKER_SECRET, 'worker-secret');
  }
  const rows = supabase.tables.ai_worker_pods;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((item) => item.slot).sort(), [2, 3]);
  for (const item of rows) {
    assert.equal(item.status, 'provisioning');
    assert.equal(item.matches_per_pod, 4);
    assert.equal(item.container_disk_gb, 15);
    assert.equal(item.volume_disk_gb, 0);
    assert.equal(item.health_url, `https://${item.pod_id}-8000.proxy.runpod.net/healthz`);
  }
  assert.equal(summary.pods.length, 3);
  assert.equal(summary.pods[0].role, 'primary');
  assert.equal(summary.pods[0].matches_per_pod, 4);
});

test('autoscaler marks healthy scaled pods running and stops surplus pods on scale-in', async () => {
  const row = controllerRow({ active_matches: 9 });
  const supabase = createFakeSupabase({
    tables: { ai_worker_controller: [row], ai_worker_pods: [] },
  });
  const cfg = baseConfig();
  const runpod = fakeFetch({ healthOk: false });
  await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 9, row);

  runpod.state.healthOk = true;
  const healthy = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0 + 60_000, 9, row);
  assert.equal(runpod.state.health.length, 2);
  assert.equal(healthy.activePods, 3);
  assert.equal(healthy.totalCapacityMatches, 12);
  assert.equal(healthy.pods.filter((pod) => pod.role === 'scale' && pod.status === 'running').length, 2);

  runpod.state.healthOk = false;
  const scaledIn = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0 + 120_000, 1, row);
  assert.equal(scaledIn.desiredPods, 1);
  assert.equal(scaledIn.activePods, 1);
  assert.equal(scaledIn.totalCapacityMatches, 4);
  assert.equal(runpod.state.stopped.length, 2);
  assert.deepEqual(runpod.state.stopped.map((call) => call.action), ['stop', 'stop']);
  const rows = supabase.tables.ai_worker_pods;
  assert.equal(rows.every((item) => item.status === 'stopped' && item.desired === false), true);
});

test('autoscaler keeps a scaled pod that owns a recent sticky match route on scale-in', async () => {
  const row = controllerRow({ active_matches: 1 });
  const podH1 = 'https://pod-route-2-8000.proxy.runpod.net';
  const podH2 = 'https://pod-route-3-8000.proxy.runpod.net';
  const supabase = createFakeSupabase({
    tables: {
      ai_worker_controller: [row],
      ai_worker_pods: [
        {
          slot: 2,
          pod_id: 'pod_route_2',
          health_url: `${podH1}/healthz`,
          status: 'running',
          desired: true,
          matches_per_pod: 4,
          container_disk_gb: 15,
          volume_disk_gb: 0,
          last_error: null,
        },
        {
          slot: 3,
          pod_id: 'pod_route_3',
          health_url: `${podH2}/healthz`,
          status: 'running',
          desired: true,
          matches_per_pod: 4,
          container_disk_gb: 15,
          volume_disk_gb: 0,
          last_error: null,
        },
      ],
      ai_worker_match_routes: [
        { match_id: 'match_route_active', target_base: podH1, updated_at: new Date(T0).toISOString() },
        { match_id: 'match_route_old', target_base: podH2, updated_at: new Date(T0 - 3 * 60 * 60 * 1000).toISOString() },
      ],
    },
  });
  const cfg = baseConfig();
  const runpod = fakeFetch({ healthOk: false });
  const summary = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 1, row);
  assert.equal(runpod.state.stopped.length, 1);
  assert.equal(runpod.state.stopped[0].podId, 'pod_route_3');
  const kept = supabase.tables.ai_worker_pods.find((pod) => pod.pod_id === 'pod_route_2');
  assert.equal(kept.status, 'running');
  assert.equal(kept.desired, true);
  const stoppedPod = supabase.tables.ai_worker_pods.find((pod) => pod.pod_id === 'pod_route_3');
  assert.equal(stoppedPod.status, 'stopped');
  assert.equal(stoppedPod.desired, false);
  assert.equal(summary.desiredPods, 1);
});

test('autoscaler skips scale-in when the sticky route table cannot be read', async () => {
  const row = controllerRow({ active_matches: 1 });
  const supabase = createFakeSupabase({
    tables: {
      ai_worker_controller: [row],
      ai_worker_pods: [
        {
          slot: 2,
          pod_id: 'pod_route_2',
          health_url: 'https://pod-route-2-8000.proxy.runpod.net/healthz',
          status: 'running',
          desired: true,
          matches_per_pod: 4,
          container_disk_gb: 15,
          volume_disk_gb: 0,
          last_error: null,
        },
      ],
    },
    failures: { 'ai_worker_match_routes.select': { message: 'routes down' } },
  });
  const cfg = baseConfig();
  const runpod = fakeFetch({ healthOk: false });
  const summary = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 1, row);
  assert.equal(runpod.state.stopped.length, 0);
  assert.equal(supabase.tables.ai_worker_pods[0].status, 'running');
  assert.match(summary.autoscalerError ?? '', /match routes unavailable/i);
});

test('autoscaler recovers error-state pods when healthy and restarts externally stopped pods', async () => {
  const row = controllerRow({ active_matches: 9 });
  const supabase = createFakeSupabase({
    tables: {
      ai_worker_controller: [row],
      ai_worker_pods: [
        { slot: 2, pod_id: 'pod_err_2', health_url: 'https://pod-err-2-8000.proxy.runpod.net/healthz', status: 'error', desired: true, matches_per_pod: 4, container_disk_gb: 15, volume_disk_gb: 0, last_error: 'old failure' },
        { slot: 3, pod_id: 'pod_err_3', health_url: 'https://pod-err-3-8000.proxy.runpod.net/healthz', status: 'error', desired: true, matches_per_pod: 4, container_disk_gb: 15, volume_disk_gb: 0, last_error: 'old failure' },
      ],
    },
  });
  const cfg = baseConfig();
  const runpod = fakeFetch({ healthOk: true });
  const recovered = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 9, row);
  assert.equal(runpod.state.health.length, 2);
  assert.equal(runpod.state.created.length, 0);
  assert.equal(recovered.activePods, 3);
  assert.equal(recovered.totalCapacityMatches, 12);
  assert.equal(supabase.tables.ai_worker_pods.every((item) => item.status === 'running' && item.last_error === null), true);

  runpod.state.healthOk = false;
  const restarting = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0 + 60_000, 9, row);
  assert.equal(runpod.state.stopped.length, 2);
  assert.equal(runpod.state.stopped.every((call) => call.action === 'start'), true);
  assert.equal(restarting.activePods, 1);
  assert.equal(supabase.tables.ai_worker_pods.every((item) => item.status === 'provisioning'), true);
});

test('autoscaler fails closed without RunPod calls when the pod registry cannot be read', async () => {
  const row = controllerRow({ active_matches: 9 });
  const supabase = createFakeSupabase({
    tables: { ai_worker_controller: [row], ai_worker_pods: [] },
  });
  const originalFrom = supabase.from.bind(supabase);
  supabase.from = (table) =>
    table === 'ai_worker_pods'
      ? { select: async () => ({ data: null, error: { message: 'registry offline' } }) }
      : originalFrom(table);
  const cfg = baseConfig();
  const runpod = fakeFetch();
  const summary = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 9, row);
  assert.equal(runpod.state.created.length, 0);
  assert.equal(runpod.state.stopped.length, 0);
  assert.equal(runpod.state.health.length, 0);
  assert.match(summary.autoscalerError ?? '', /registry unavailable/i);
  assert.equal(supabase.tables.ai_worker_pods.length, 0);
});

test('autoscaler without a RunPod template keeps the primary pod only and reports the missing template', async () => {
  const row = controllerRow({ active_matches: 12 });
  const supabase = createFakeSupabase({
    tables: { ai_worker_controller: [row], ai_worker_pods: [] },
  });
  const cfg = baseConfig({ podTemplateId: undefined });
  const runpod = fakeFetch();
  const summary = await reconcileWorkerPods(supabase, cfg, runpod.fetchImpl, T0, 12, row);
  assert.equal(runpod.state.created.length, 0);
  assert.equal(runpod.state.stopped.length, 0);
  assert.equal(runpod.state.health.length, 0);
  assert.equal(summary.autoscalingEnabled, false);
  assert.equal(summary.desiredPods, 1);
  assert.match(summary.autoscalerError ?? '', /RUNPOD_POD_TEMPLATE_ID|RUNPOD_TEMPLATE_ID/);
  assert.equal(supabase.tables.ai_worker_pods.length, 0);
});

test('stale ai_worker_match_routes rows older than 24 hours are deleted while recent rows stay', async () => {
  const old = new Date(T0 - 25 * 60 * 60 * 1000).toISOString();
  const recent = new Date(T0 - 23 * 60 * 60 * 1000).toISOString();
  const supabase = createFakeSupabase({
    tables: {
      ai_worker_match_routes: [
        { match_id: 'match_old', target_base: 'https://pod-old-8000.proxy.runpod.net', updated_at: old },
        { match_id: 'match_recent', target_base: 'https://pod-new-8000.proxy.runpod.net', updated_at: recent },
      ],
    },
  });
  const deleted = await cleanupStaleMatchRoutes(supabase, T0);
  assert.equal(deleted, 1);
  assert.deepEqual(
    supabase.tables.ai_worker_match_routes.map((row) => row.match_id),
    ['match_recent'],
  );
  assert.equal(supabase.calls.deletes.length, 1);
  assert.equal(supabase.calls.deletes[0].table, 'ai_worker_match_routes');
});
