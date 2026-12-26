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

function request(path, { method = 'GET', token, cookie } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (cookie) headers.cookie = cookie;
  return new Request(`https://vanta.example${path}`, {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: '{}' }),
  });
}

test('edge proxy exposes the expected same-origin worker paths', () => {
  assert.deepEqual(config.path, [
    '/wager/*',
    '/clip-review/*',
    '/vision/*',
    '/gatekeeper/*',
    '/healthz',
    '/health',
  ]);
});

test('anonymous callers cannot trigger AI jobs through the edge proxy', async () => {
  const mock = withMock(makeEnv());
  try {
    for (const path of ['/vision/sessions', '/clip-review/sandbox-scan', '/gatekeeper/self-test']) {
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
    const start = await handler(request('/wager/w_abc123?view=spectator', { method: 'POST' }));
    assert.equal(start.status, 403);
    assert.equal((await handler(request('/health'))).status, 200);
    assert.equal((await handler(request('/vision/eventsub', { method: 'POST' }))).status, 200);

    const workerCalls = mock.calls.filter((call) => call.url.startsWith('https://worker.example'));
    assert.deepEqual(
      workerCalls.map((call) => call.url),
      [
        'https://worker.example/wager/w_abc123?view=spectator',
        'https://worker.example/health',
        'https://worker.example/vision/eventsub',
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
