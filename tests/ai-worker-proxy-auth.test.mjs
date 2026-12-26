import test from 'node:test';
import assert from 'node:assert/strict';
import handler, { config } from '../netlify/edge-functions/ai-worker-proxy.ts';

function makeEnv(overrides = {}) {
  return {
    AI_VISION_WORKER_URL: 'https://worker.example',
    AI_WORKER_SECRET: 'worker-secret',
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
    ...overrides,
  };
}

function withMock(env, workerFetch) {
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const calls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    calls.push({
      url: target,
      method: (init.method ?? 'GET').toUpperCase(),
      authorization: headers.get('authorization'),
      workerSecret: headers.get('x-vanta-worker-secret'),
      cookie: headers.get('cookie'),
    });
    if (target === 'https://project.supabase.co/auth/v1/user') {
      const auth = headers.get('authorization');
      if (auth === 'Bearer bad-token') return new Response('{}', { status: 401 });
      return Response.json({ id: auth === 'Bearer staff-token' ? 'staff-1' : 'player-1' });
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/profiles')) {
      const staff = target.includes('staff-1');
      return Response.json([{ role: staff ? 'owner' : 'player', staff_status: 'active' }]);
    }
    if (workerFetch) return workerFetch(target, init);
    return Response.json({ ok: true }, { headers: { 'set-cookie': 'should-not-pass=1' } });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = previousFetch;
      globalThis.Netlify = previousNetlify;
    },
  };
}

function request(path, { method = 'GET', token, cookie, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  if (method !== 'GET' && body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`https://vanta.example${path}`, {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: body ?? '{}' }),
  });
}

test('edge proxy exposes the expected same-origin worker paths', () => {
  assert.deepEqual(config.path, [
    '/wager/*',
    '/clip-review/*',
    '/vision/*',
    '/gatekeeper/*',
    '/start-wager',
    '/stream/start',
    '/healthz',
    '/health',
  ]);
});

test('anonymous callers cannot trigger AI jobs through the edge proxy', async () => {
  const mock = withMock(makeEnv());
  try {
    for (const path of [
      '/vision/sessions',
      '/clip-review/sandbox-scan',
      '/gatekeeper/self-test',
      '/start-wager',
      '/stream/start',
      '/wager/w_abc123/submit-scores',
    ]) {
      const response = await handler(request(path, { method: 'POST' }));
      assert.equal(response.status, 401, path);
    }
    assert.equal(mock.calls.length, 0);
    const workerCalls = mock.calls.filter((call) => call.url.startsWith('https://worker.example'));
    assert.equal(workerCalls.length, 0);
  } finally {
    mock.restore();
  }
});

test('public spectator feed, health and EventSub bypass session auth safely', async () => {
  const mock = withMock(makeEnv());
  try {
    const spectator = await handler(request('/wager/w_abc123?view=spectator'));
    assert.equal(spectator.status, 200);
    const full = await handler(request('/wager/w_abc123?view=full'));
    assert.equal(full.status, 403);
    const duplicateView = await handler(request('/wager/w_abc123?view=spectator&view=full'));
    assert.equal(duplicateView.status, 403);
    assert.equal((await duplicateView.json()).error, 'SPECTATOR_VIEW_REQUIRED');
    const start = await handler(request('/wager/w_abc123?view=spectator', { method: 'POST' }));
    assert.equal(start.status, 403);
    assert.equal((await handler(request('/health'))).status, 200);
    assert.equal((await handler(request('/vision/eventsub', { method: 'POST' }))).status, 200);
    // Extra query parameters are stripped on public watch; only the canonical view reaches the worker.
    assert.equal((await handler(request('/wager/w_abc123?view=spectator&foo=full'))).status, 200);

    const workerCalls = mock.calls.filter((call) => call.url.startsWith('https://worker.example'));
    assert.deepEqual(
      workerCalls.map((call) => call.url),
      [
        'https://worker.example/wager/w_abc123?view=spectator',
        'https://worker.example/health',
        'https://worker.example/vision/eventsub',
        'https://worker.example/wager/w_abc123?view=spectator',
      ],
    );
    assert.ok(workerCalls.every((call) => call.workerSecret === 'worker-secret'));
  } finally {
    mock.restore();
  }
});

test('signed-in players can use gatekeeper self-test but not staff vision endpoints', async () => {
  const mock = withMock(makeEnv());
  try {
    const selfTest = await handler(
      request('/gatekeeper/self-test', { method: 'POST', token: 'player-token', cookie: 'session=secret' }),
    );
    assert.equal(selfTest.status, 200);
    const vision = await handler(request('/vision/health', { token: 'player-token' }));
    assert.equal(vision.status, 403);
    assert.equal((await vision.json()).error, 'STAFF_REQUIRED');

    const workerCalls = mock.calls.filter((call) => call.url.startsWith('https://worker.example'));
    assert.equal(workerCalls.length, 1);
    assert.equal(workerCalls[0].workerSecret, 'worker-secret');
    assert.equal(workerCalls[0].authorization, null);
    assert.equal(workerCalls[0].cookie, null);
  } finally {
    mock.restore();
  }
});

test('active staff can reach vision and clip routes; invalid tokens are rejected', async () => {
  const mock = withMock(makeEnv());
  try {
    const vision = await handler(request('/vision/health', { token: 'staff-token', cookie: 'session=secret' }));
    assert.equal(vision.status, 200);
    const clip = await handler(
      request('/clip-review/sandbox-scan', { method: 'POST', token: 'staff-token' }),
    );
    assert.equal(clip.status, 200);
    assert.equal((await clip.headers.get('set-cookie')) ?? null, null);
    assert.equal((await handler(request('/vision/health', { token: 'staff-token' }))).status, 200); // auth cache
    assert.equal(
      (await handler(request('/gatekeeper/self-test', { method: 'POST', token: 'bad-token' }))).status,
      401,
    );
    const workerCalls = mock.calls.filter((call) => call.url.startsWith('https://worker.example'));
    assert.equal(workerCalls.length, 3);
    assert.ok(workerCalls.every((call) => call.workerSecret === 'worker-secret'));
  } finally {
    mock.restore();
  }
});

test('edge proxy routes work across live scaled pods and keeps wager reads sticky', async () => {
  const env = makeEnv({ SUPABASE_SERVICE_ROLE_KEY: 'service-key' });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const registryCalls = [];
  const workerCalls = [];
  const routeStore = new Map();
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      registryCalls.push({ url: target, apikey: headers.get('apikey') });
      return Response.json([
        { slot: 2, pod_id: 'pod_a', health_url: 'https://pod-a-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
        { slot: 3, pod_id: 'pod_b', health_url: 'https://pod-b-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      registryCalls.push({ url: target, apikey: headers.get('apikey') });
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      registryCalls.push({ url: target, apikey: headers.get('apikey') });
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      if (method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'));
        const prefer = String(headers.get('prefer') ?? '');
        if (prefer.includes('ignore-duplicates')) {
          if (routeStore.has(body.match_id)) return Response.json([]);
          routeStore.set(body.match_id, body.target_base);
          return Response.json([{ match_id: body.match_id, target_base: body.target_base }], { status: 201 });
        }
        routeStore.set(body.match_id, body.target_base);
        return new Response(null, { status: 204 });
      }
    }
    workerCalls.push({ url: target, secret: headers.get('x-vanta-worker-secret') });
    return Response.json({ ok: true });
  };
  try {
    assert.equal((await handler(request('/health'))).status, 200);
    assert.equal(workerCalls[0].url, 'https://worker.example/health');

    // Public EventSub calls are stateless and rotate across the whole live pool.
    assert.equal((await handler(request('/vision/eventsub', { method: 'POST' }))).status, 200);
    assert.equal((await handler(request('/vision/eventsub', { method: 'POST' }))).status, 200);
    assert.equal((await handler(request('/vision/eventsub', { method: 'POST' }))).status, 200);
    const events = [...new Set(workerCalls.slice(1).map((call) => new URL(call.url).origin))].sort();
    assert.deepEqual(events, [
      'https://pod-a-8000.proxy.runpod.net',
      'https://pod-b-8000.proxy.runpod.net',
      'https://worker.example',
    ]);

    // Spectator wager reads for the same match always reach the same pod.
    assert.equal((await handler(request('/wager/w_same?view=spectator'))).status, 200);
    assert.equal((await handler(request('/wager/w_same?view=spectator'))).status, 200);
    const wagerOrigins = workerCalls
      .filter((call) => call.url.includes('/wager/w_same'))
      .map((call) => new URL(call.url).origin);
    assert.equal(wagerOrigins.length, 2);
    assert.equal(wagerOrigins[0], wagerOrigins[1]);
    assert.ok([
      'https://worker.example',
      'https://pod-a-8000.proxy.runpod.net',
      'https://pod-b-8000.proxy.runpod.net',
    ].includes(wagerOrigins[0]));
    assert.ok(workerCalls.every((call) => call.secret === 'worker-secret'));
    assert.ok(registryCalls.length >= 2);
    assert.ok(registryCalls.every((call) => call.apikey === 'service-key'));
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('edge proxy falls back to the primary worker when the pod registry read fails', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://worker-fallback.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const workerCalls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.includes('/rest/v1/ai_worker_pods') || target.includes('/rest/v1/ai_worker_controller')) {
      return new Response('down', { status: 503 });
    }
    workerCalls.push({ url: target, secret: headers.get('x-vanta-worker-secret') });
    return Response.json({ ok: true });
  };
  try {
    assert.equal((await handler(request('/health'))).status, 200);
    assert.equal(workerCalls.length, 1);
    assert.equal(workerCalls[0].url, 'https://worker-fallback.example/health');
    assert.equal(workerCalls[0].secret, 'worker-secret');
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('edge proxy fails closed when the worker secret or Supabase auth config is missing', async () => {
  let mock = withMock(makeEnv({ AI_WORKER_SECRET: '' }));
  try {
    assert.equal((await handler(request('/health'))).status, 503);
    assert.equal(mock.calls.length, 0);
  } finally {
    mock.restore();
  }
  mock = withMock(makeEnv({ SUPABASE_URL: '', SUPABASE_ANON_KEY: '' }));
  try {
    const response = await handler(request('/gatekeeper/self-test', { method: 'POST', token: 'uncached-player-token' }));
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, 'AUTH_NOT_CONFIGURED');
    assert.equal(mock.calls.filter((call) => call.url.startsWith('https://worker.example')).length, 0);
  } finally {
    mock.restore();
  }
});

test('scaled match start, watch and score submission share one persistent sticky pod', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://primary-sticky.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const routeStore = new Map();
  const wagers = new Map();
  const routeCalls = [];
  const workerCalls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      return Response.json([
        { slot: 2, pod_id: 'pod_s1', health_url: 'https://pod-s1-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
        { slot: 3, pod_id: 'pod_s2', health_url: 'https://pod-s2-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      const prefer = String(headers.get('prefer') ?? '');
      routeCalls.push({ method, prefer, body, apikey: headers.get('apikey') });
      if (prefer.includes('ignore-duplicates')) {
        if (routeStore.has(body.match_id)) return Response.json([]);
        routeStore.set(body.match_id, body.target_base);
        return Response.json([{ match_id: body.match_id, target_base: body.target_base }], { status: 201 });
      }
      routeStore.set(body.match_id, body.target_base);
      return new Response(null, { status: 204 });
    }
    const parsed = new URL(target);
    const origin = parsed.origin;
    const path = parsed.pathname;
    const body = init.body ? String(init.body) : null;
    workerCalls.push({ url: target, method, origin, path, body, secret: headers.get('x-vanta-worker-secret') });
    if (path === '/start-wager' && method === 'POST') {
      const payload = JSON.parse(body);
      wagers.set(payload.match_id, origin);
      return Response.json({ status: 'accepted', accepted: true, match_id: payload.match_id });
    }
    const watch = /^\/wager\/([^/]+)$/.exec(path);
    const submit = /^\/wager\/([^/]+)\/submit-scores$/.exec(path);
    if (watch || submit) {
      const id = decodeURIComponent((watch || submit)[1]);
      if (wagers.get(id) !== origin) return Response.json({ error: 'WAGER_NOT_FOUND' }, { status: 404 });
      if (submit) return Response.json({ status: 'confirmed_by_players' });
      return Response.json({ match_id: id, status: 'live' });
    }
    return Response.json({ ok: true });
  };
  try {
    const matchId = 'match-sticky-1';
    const start = await handler(
      request('/start-wager', {
        method: 'POST',
        token: 'service-key',
        body: JSON.stringify({ match_id: matchId, wager_config: { game: 'bo6' } }),
      }),
    );
    assert.equal(start.status, 200);
    const assigned = routeStore.get(matchId);
    assert.ok(assigned, 'start persists a route');

    const watch = await handler(request(`/wager/${matchId}?view=spectator`));
    assert.equal(watch.status, 200);
    const submitBody = JSON.stringify({ player_a_score: 10, player_b_score: 4 });
    const submit = await handler(
      request(`/wager/${matchId}/submit-scores`, { method: 'POST', token: 'service-key', body: submitBody }),
    );
    assert.equal(submit.status, 200);

    const origins = workerCalls.map((call) => call.origin);
    assert.equal(origins.length, 3);
    assert.ok(origins.every((origin) => origin === assigned), JSON.stringify(origins));
    assert.equal(workerCalls[0].path, '/start-wager');
    assert.equal(workerCalls[0].body, JSON.stringify({ match_id: matchId, wager_config: { game: 'bo6' } }));
    assert.equal(workerCalls[2].path, `/wager/${matchId}/submit-scores`);
    assert.equal(workerCalls[2].body, submitBody);
    assert.ok(workerCalls.every((call) => call.secret === 'worker-secret'));
    assert.ok(routeCalls.length >= 1);
    assert.ok(routeCalls.every((call) => call.apikey === 'service-key' && call.body.match_id === matchId));
    assert.equal(routeStore.get(matchId), assigned);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('watch and score submission retry a stale pod and update the stored match route', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://primary-heal.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const podH1 = 'https://pod-h1-8000.proxy.runpod.net';
  const podH2 = 'https://pod-h2-8000.proxy.runpod.net';
  const routeStore = new Map([
    ['match-moved', podH1],
    ['match-submit-move', podH1],
  ]);
  const wagers = new Map([
    ['match-moved', podH2],
    ['match-submit-move', podH2],
  ]);
  const workerCalls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      return Response.json([
        { slot: 2, pod_id: 'pod_h1', health_url: `${podH1}/healthz`, status: 'running', desired: true },
        { slot: 3, pod_id: 'pod_h2', health_url: `${podH2}/healthz`, status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      const prefer = String(headers.get('prefer') ?? '');
      if (prefer.includes('ignore-duplicates')) {
        if (routeStore.has(body.match_id)) return Response.json([]);
        routeStore.set(body.match_id, body.target_base);
        return Response.json([{ match_id: body.match_id, target_base: body.target_base }], { status: 201 });
      }
      routeStore.set(body.match_id, body.target_base);
      return new Response(null, { status: 204 });
    }
    const parsed = new URL(target);
    const origin = parsed.origin;
    const path = parsed.pathname;
    const body = init.body ? String(init.body) : null;
    workerCalls.push({ url: target, method, origin, path, body, secret: headers.get('x-vanta-worker-secret') });
    const match = /^\/wager\/([^/]+)(?:\/submit-scores)?$/.exec(path);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (wagers.get(id) !== origin) return Response.json({ error: 'WAGER_NOT_FOUND' }, { status: 404 });
      return Response.json({ ok: true, match_id: id });
    }
    return Response.json({ ok: true });
  };
  try {
    const watch = await handler(request('/wager/match-moved?view=spectator'));
    assert.equal(watch.status, 200);
    assert.equal(routeStore.get('match-moved'), podH2);
    const watchCalls = workerCalls.filter((call) => call.path === '/wager/match-moved');
    assert.ok(watchCalls.length >= 2);
    assert.equal(watchCalls.at(-1).origin, podH2);
    assert.ok(watchCalls.every((call) => call.secret === 'worker-secret'));

    const submitBody = JSON.stringify({ player_a_score: 3, player_b_score: 2 });
    const submit = await handler(
      request('/wager/match-submit-move/submit-scores', {
        method: 'POST',
        token: 'service-key',
        body: submitBody,
      }),
    );
    assert.equal(submit.status, 200);
    assert.equal(routeStore.get('match-submit-move'), podH2);
    const submitCalls = workerCalls.filter((call) => call.path === '/wager/match-submit-move/submit-scores');
    assert.ok(submitCalls.length >= 2);
    const finalSubmit = submitCalls.at(-1);
    assert.equal(finalSubmit.origin, podH2);
    assert.equal(finalSubmit.body, submitBody);
    assert.ok(submitCalls.every((call) => call.body === submitBody && call.secret === 'worker-secret'));
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('match start and score routes require a participant, staff or service caller', async () => {
  const env = makeEnv({ AI_VISION_WORKER_URL: 'https://primary-authmatch.example' });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const participantMatch = '11111111-1111-4111-8111-111111111111';
  const otherMatch = '22222222-2222-4222-8222-222222222222';
  const matchesCalls = [];
  const workerCalls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target === 'https://project.supabase.co/auth/v1/user') {
      const auth = headers.get('authorization');
      if (auth === 'Bearer match-staff-token') return Response.json({ id: 'staff-auth-1' });
      if (auth === 'Bearer match-player-token') return Response.json({ id: 'player-auth-1' });
      return new Response('{}', { status: 401 });
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/profiles')) {
      const staff = target.includes('staff-auth-1');
      return Response.json([{ role: staff ? 'manager' : 'player', staff_status: 'active' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/matches')) {
      matchesCalls.push({ url: target, authorization: headers.get('authorization') });
      const id = /id=eq\.([^&]+)/.exec(target)?.[1] ?? '';
      if (id === participantMatch) {
        return Response.json([{ player_a: 'player-auth-1', player_b: 'player-2', teammate1_id: null, teammate2_id: null }]);
      }
      return Response.json([{ player_a: 'other-1', player_b: 'other-2', teammate1_id: null, teammate2_id: null }]);
    }
    workerCalls.push({
      url: target,
      path: new URL(target).pathname,
      body: init.body ? String(init.body) : null,
      secret: headers.get('x-vanta-worker-secret'),
    });
    return Response.json({ ok: true });
  };
  try {
    const anon = await handler(
      request('/start-wager', { method: 'POST', body: JSON.stringify({ match_id: participantMatch }) }),
    );
    assert.equal(anon.status, 401);
    assert.equal(matchesCalls.length, 0);
    assert.equal(workerCalls.length, 0);

    const participantStart = await handler(
      request('/start-wager', {
        method: 'POST',
        token: 'match-player-token',
        body: JSON.stringify({ match_id: participantMatch }),
      }),
    );
    assert.equal(participantStart.status, 200);
    assert.equal(workerCalls.length, 1);
    assert.equal(workerCalls[0].path, '/start-wager');
    assert.equal(workerCalls[0].body, JSON.stringify({ match_id: participantMatch }));
    assert.ok(matchesCalls.some((call) => call.url.includes(participantMatch)));

    const outsiderStart = await handler(
      request('/stream/start', {
        method: 'POST',
        token: 'match-player-token',
        body: JSON.stringify({ match_id: otherMatch }),
      }),
    );
    assert.equal(outsiderStart.status, 403);
    assert.equal((await outsiderStart.json()).error, 'NOT_PARTICIPANT');
    assert.equal(workerCalls.length, 1);

    const participantSubmit = await handler(
      request(`/wager/${participantMatch}/submit-scores`, {
        method: 'POST',
        token: 'match-player-token',
        body: JSON.stringify({ player_a_score: 5 }),
      }),
    );
    assert.equal(participantSubmit.status, 200);
    assert.equal(workerCalls.length, 2);
    assert.equal(workerCalls[1].body, JSON.stringify({ player_a_score: 5 }));

    const outsiderSubmit = await handler(
      request(`/wager/${otherMatch}/submit-scores`, {
        method: 'POST',
        token: 'match-player-token',
        body: JSON.stringify({ player_a_score: 5 }),
      }),
    );
    assert.equal(outsiderSubmit.status, 403);
    assert.equal(workerCalls.length, 2);

    const staffStart = await handler(
      request('/start-wager', {
        method: 'POST',
        token: 'match-staff-token',
        body: JSON.stringify({ match_id: otherMatch }),
      }),
    );
    assert.equal(staffStart.status, 200);
    assert.equal(workerCalls.length, 3);
    assert.ok(workerCalls.every((call) => call.secret === 'worker-secret'));
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('start without match_id claims a sticky route from the worker response', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://primary-generated.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const routeStore = new Map();
  const wagers = new Map();
  const workerCalls = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      return Response.json([
        { slot: 2, pod_id: 'pod_g1', health_url: 'https://pod-g1-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      const prefer = String(headers.get('prefer') ?? '');
      if (prefer.includes('ignore-duplicates')) {
        if (routeStore.has(body.match_id)) return Response.json([]);
        routeStore.set(body.match_id, body.target_base);
        return Response.json([{ match_id: body.match_id, target_base: body.target_base }], { status: 201 });
      }
      routeStore.set(body.match_id, body.target_base);
      return new Response(null, { status: 204 });
    }
    const parsed = new URL(target);
    const origin = parsed.origin;
    const path = parsed.pathname;
    workerCalls.push({ url: target, path, origin, method, secret: headers.get('x-vanta-worker-secret') });
    if (path === '/stream/start' && method === 'POST') {
      const matchId = 'w_generated_1';
      wagers.set(matchId, origin);
      return Response.json({ status: 'accepted', accepted: true, match_id: matchId });
    }
    const watch = /^\/wager\/([^/]+)$/.exec(path);
    if (watch) {
      const id = decodeURIComponent(watch[1]);
      if (wagers.get(id) !== origin) return Response.json({ error: 'WAGER_NOT_FOUND' }, { status: 404 });
      return Response.json({ match_id: id, status: 'live' });
    }
    return Response.json({ ok: true });
  };
  try {
    const start = await handler(request('/stream/start', { method: 'POST', token: 'service-key', body: '{}' }));
    assert.equal(start.status, 200);
    const startOrigin = workerCalls[0].origin;
    assert.equal(workerCalls[0].path, '/stream/start');
    assert.equal(routeStore.get('w_generated_1'), startOrigin);

    const watch = await handler(request('/wager/w_generated_1?view=spectator'));
    assert.equal(watch.status, 200);
    const watchCall = workerCalls.find((call) => call.path === '/wager/w_generated_1');
    assert.equal(watchCall.origin, startOrigin);
    assert.ok(workerCalls.every((call) => call.secret === 'worker-secret'));
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('start retries a full pod and saves no route when every pod rejects capacity', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://primary-capacity.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const routeStore = new Map();
  const wagers = new Map();
  const routeSaves = [];
  const workerCalls = [];
  const startAttempts = new Map();
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      return Response.json([
        { slot: 2, pod_id: 'pod_c1', health_url: 'https://pod-c1-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
        { slot: 3, pod_id: 'pod_c2', health_url: 'https://pod-c2-8000.proxy.runpod.net/healthz', status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      routeSaves.push(body);
      routeStore.set(body.match_id, body.target_base);
      return new Response(null, { status: 204 });
    }
    const parsed = new URL(target);
    const origin = parsed.origin;
    const path = parsed.pathname;
    const body = init.body ? String(init.body) : null;
    workerCalls.push({ origin, path, body, secret: headers.get('x-vanta-worker-secret') });
    if ((path === '/start-wager' || path === '/stream/start') && method === 'POST') {
      const payload = JSON.parse(body);
      const attempt = (startAttempts.get(payload.match_id) ?? 0) + 1;
      startAttempts.set(payload.match_id, attempt);
      const full = payload.match_id === 'match-all-full' || attempt === 1;
      if (full) {
        return Response.json({
          status: 'queue_full_manual_review',
          accepted: false,
          match_id: payload.match_id,
          active_matches: 4,
          max_concurrent_matches: 4,
        });
      }
      wagers.set(payload.match_id, origin);
      return Response.json({ status: 'accepted', accepted: true, match_id: payload.match_id });
    }
    const watch = /^\/wager\/([^/]+)$/.exec(path);
    if (watch) {
      const id = decodeURIComponent(watch[1]);
      if (wagers.get(id) !== origin) return Response.json({ error: 'WAGER_NOT_FOUND' }, { status: 404 });
      return Response.json({ match_id: id, status: 'live' });
    }
    return Response.json({ ok: true });
  };
  try {
    const startBody = JSON.stringify({ match_id: 'match-capacity' });
    const start = await handler(request('/start-wager', { method: 'POST', token: 'service-key', body: startBody }));
    assert.equal(start.status, 200);
    assert.equal((await start.json()).accepted, true);
    const startCalls = workerCalls.filter((call) => call.path === '/start-wager');
    assert.equal(startCalls.length, 2);
    assert.notEqual(startCalls[0].origin, startCalls[1].origin, 'full pod must fail over to another pod');
    assert.equal(startCalls[0].body, startBody);
    assert.equal(startCalls[1].body, startBody);
    const acceptedOrigin = startCalls[1].origin;
    assert.equal(routeStore.get('match-capacity'), acceptedOrigin);
    assert.equal(routeSaves.filter((save) => save.match_id === 'match-capacity').length, 1);
    assert.equal(routeSaves.find((save) => save.match_id === 'match-capacity').target_base, acceptedOrigin);

    const watch = await handler(request('/wager/match-capacity?view=spectator'));
    assert.equal(watch.status, 200);
    const watchCall = workerCalls.find((call) => call.path === '/wager/match-capacity');
    assert.equal(watchCall.origin, acceptedOrigin);

    const allFull = await handler(
      request('/stream/start', {
        method: 'POST',
        token: 'service-key',
        body: JSON.stringify({ match_id: 'match-all-full' }),
      }),
    );
    assert.equal(allFull.status, 200);
    assert.equal((await allFull.json()).accepted, false);
    assert.equal(routeStore.has('match-all-full'), false);
    assert.equal(routeSaves.some((save) => save.match_id === 'match-all-full'), false);
    const allFullCalls = workerCalls.filter(
      (call) => call.path === '/stream/start' && call.body?.includes('match-all-full'),
    );
    assert.equal(allFullCalls.length, 3, 'tries primary plus both scaled pods before giving up');
    assert.ok(workerCalls.every((call) => call.secret === 'worker-secret'));
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});

test('score submission retries buffered POST on offline and 5xx pods and moves the route', async () => {
  const env = makeEnv({
    AI_VISION_WORKER_URL: 'https://primary-offline.example',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  });
  const previousFetch = globalThis.fetch;
  const previousNetlify = globalThis.Netlify;
  const podO1 = 'https://pod-o1-8000.proxy.runpod.net';
  const podO2 = 'https://pod-o2-8000.proxy.runpod.net';
  const routeStore = new Map([['match-offline', podO1]]);
  const wagers = new Map([['match-offline', podO2]]);
  const attempts = [];
  globalThis.Netlify = { env: { get: (key) => env[key] } };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? 'GET').toUpperCase();
    const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers ?? {});
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_pods')) {
      return Response.json([
        { slot: 2, pod_id: 'pod_o1', health_url: `${podO1}/healthz`, status: 'running', desired: true },
        { slot: 3, pod_id: 'pod_o2', health_url: `${podO2}/healthz`, status: 'running', desired: true },
      ]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_controller')) {
      return Response.json([{ observed_state: 'awake', desired_state: 'awake' }]);
    }
    if (target.startsWith('https://project.supabase.co/rest/v1/ai_worker_match_routes')) {
      if (method === 'GET') {
        const match = /match_id=eq\.([^&]+)/.exec(target);
        const id = match ? decodeURIComponent(match[1]) : '';
        return Response.json(routeStore.has(id) ? [{ target_base: routeStore.get(id) }] : []);
      }
      const body = JSON.parse(String(init.body ?? '{}'));
      routeStore.set(body.match_id, body.target_base);
      return new Response(null, { status: 204 });
    }
    const parsed = new URL(target);
    const origin = parsed.origin;
    const path = parsed.pathname;
    const body = init.body ? String(init.body) : null;
    attempts.push({ origin, path, body, secret: headers.get('x-vanta-worker-secret') });
    if (origin === podO1) throw new TypeError('fetch failed');
    if (origin === 'https://primary-offline.example') {
      return Response.json({ error: 'UPSTREAM_DOWN' }, { status: 503 });
    }
    const submit = /^\/wager\/([^/]+)\/submit-scores$/.exec(path);
    if (submit && origin === podO2 && wagers.get(decodeURIComponent(submit[1])) === origin) {
      return Response.json({ status: 'confirmed_by_players' });
    }
    return Response.json({ error: 'WAGER_NOT_FOUND' }, { status: 404 });
  };
  try {
    const body = JSON.stringify({ player_a_score: 7, player_b_score: 5 });
    const response = await handler(
      request('/wager/match-offline/submit-scores', { method: 'POST', token: 'service-key', body }),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(
      attempts.map((attempt) => attempt.origin),
      [podO1, 'https://primary-offline.example', podO2],
    );
    assert.ok(attempts.every((attempt) => attempt.body === body));
    assert.ok(attempts.every((attempt) => attempt.secret === 'worker-secret'));
    assert.equal(routeStore.get('match-offline'), podO2);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.Netlify = previousNetlify;
  }
});
