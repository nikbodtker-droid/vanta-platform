// Same-origin proxy for the Python AI worker (RunPod or local ngrok/direct URL).
// Keeps AI_WORKER_SECRET server-side and injects X-VANTA-WORKER-SECRET only after
// authorizing the caller:
//   * GET /wager/{id}?view=spectator  — public read-only spectator feed
//   * GET /healthz, /health           — public read-only health
//   * POST /vision/eventsub           — public; the worker verifies Twitch HMAC
//   * /gatekeeper/*                   — any signed-in Supabase user (Test My Stream)
//   * /vision/*, /clip-review/*       — active staff only (owner / manager / support)
// Signed-in routes verify the caller's Supabase access token and profile role
// before any worker request is sent, so anonymous external traffic cannot trigger
// AI jobs or wake RunPod. Configure in Netlify: AI_VISION_WORKER_URL,
// AI_WORKER_SECRET, and the existing public Supabase URL/key
// (VITE_SUPABASE_URL + VITE_SUPABASE_PUBLISHABLE_KEY, or SUPABASE_URL +
// SUPABASE_ANON_KEY).

type EdgeEnv = { get?: (key: string) => string | undefined };
type EdgeRequestInit = RequestInit & { duplex?: 'half' };

const PATH_CONFIG = {
  path: [
    '/wager/*',
    '/clip-review/*',
    '/vision/*',
    '/gatekeeper/*',
    '/healthz',
    '/health',
  ],
};

const STAFF_ROLES = new Set(['owner', 'manager', 'support']);
const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX = 100;
const authCache = new Map<string, { staff: boolean; role: string; at: number }>();

function getEnv(name: string): string {
  const scope = globalThis as unknown as { Netlify?: { env?: EdgeEnv } };
  try {
    return String(scope.Netlify?.env?.get?.(name) ?? '').trim();
  } catch {
    return '';
  }
}

function normalizeTarget(raw: string): string {
  let value = raw.trim().replace(/\/+$/, '');
  if (/\/healthz$/i.test(value)) value = value.replace(/\/healthz$/i, '');
  else if (/\/health$/i.test(value)) value = value.replace(/\/health$/i, '');
  else if (/\/vision$/i.test(value)) value = value.replace(/\/vision$/i, '');
  return value.replace(/\/+$/, '');
}

function jsonResponse(status: number, payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

function offlineResponse(): Response {
  return jsonResponse(503, { error: 'AI_REFEREE_OFFLINE' });
}

function supabaseAuthConfig(): { url: string; key: string } | null {
  const url = (getEnv('SUPABASE_URL') || getEnv('VITE_SUPABASE_URL')).replace(/\/+$/, '');
  const key = getEnv('SUPABASE_ANON_KEY') || getEnv('VITE_SUPABASE_PUBLISHABLE_KEY');
  if (!url || !key) return null;
  return { url, key };
}

type CallerCheck =
  | { ok: true; staff: boolean; role: string }
  | { ok: false; status: number; error: string };

async function verifyCaller(request: Request): Promise<CallerCheck> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim() ?? '';
  if (!token) return { ok: false, status: 401, error: 'AUTH_REQUIRED' };

  const cached = authCache.get(token);
  if (cached && Date.now() - cached.at < AUTH_CACHE_TTL_MS) {
    return { ok: true, staff: cached.staff, role: cached.role };
  }

  const cfg = supabaseAuthConfig();
  if (!cfg) return { ok: false, status: 503, error: 'AUTH_NOT_CONFIGURED' };

  const authHeaders = { Authorization: `Bearer ${token}`, apikey: cfg.key, Accept: 'application/json' };
  let userId = '';
  try {
    const userResponse = await fetch(`${cfg.url}/auth/v1/user`, {
      headers: authHeaders,
      signal: AbortSignal.timeout(5000),
    });
    if (userResponse.status === 401 || userResponse.status === 403) {
      return { ok: false, status: 401, error: 'INVALID_SESSION' };
    }
    if (!userResponse.ok) return { ok: false, status: 503, error: 'AUTH_UNAVAILABLE' };
    const user = (await userResponse.json()) as { id?: unknown; user?: { id?: unknown } };
    userId = String(user.id ?? user.user?.id ?? '');
    if (!userId) return { ok: false, status: 401, error: 'INVALID_SESSION' };
  } catch {
    return { ok: false, status: 503, error: 'AUTH_UNAVAILABLE' };
  }

  let role = 'player';
  let staff = false;
  try {
    const profileResponse = await fetch(
      `${cfg.url}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=role,staff_status`,
      { headers: authHeaders, signal: AbortSignal.timeout(5000) },
    );
    if (!profileResponse.ok) return { ok: false, status: 503, error: 'PROFILE_UNAVAILABLE' };
    const rows = (await profileResponse.json()) as Array<{ role?: unknown; staff_status?: unknown }>;
    const profile = Array.isArray(rows) ? rows[0] : null;
    role = String(profile?.role ?? 'player');
    staff = String(profile?.staff_status ?? '') === 'active' && STAFF_ROLES.has(role);
  } catch {
    return { ok: false, status: 503, error: 'PROFILE_UNAVAILABLE' };
  }

  if (authCache.size >= AUTH_CACHE_MAX) authCache.clear();
  authCache.set(token, { staff, role, at: Date.now() });
  return { ok: true, staff, role };
}

export default async function handler(request: Request): Promise<Response> {
  const target = normalizeTarget(getEnv('AI_VISION_WORKER_URL') || getEnv('AI_REFEREE_URL'));
  if (!target) return offlineResponse();

  const incoming = new URL(request.url);
  const path = incoming.pathname;
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204 });

  // Route authorization BEFORE any worker call or secret injection.
  if (path === '/healthz' || path === '/health') {
    if (method !== 'GET') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
  } else if (path === '/vision/eventsub') {
    if (method !== 'POST' && method !== 'GET') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
    // Twitch signs EventSub with its own HMAC; the worker verifies TWITCH_EVENTSUB_SECRET.
  } else if (path.startsWith('/wager/')) {
    // Public watch feed is read-only and spectator-sanitized only.
    if (method !== 'GET' || !/^\/wager\/[A-Za-z0-9._-]{1,80}$/.test(path)) {
      return jsonResponse(403, { error: 'FORBIDDEN' });
    }
    if (incoming.searchParams.get('view') !== 'spectator') {
      return jsonResponse(403, { error: 'SPECTATOR_VIEW_REQUIRED' });
    }
  } else if (path.startsWith('/gatekeeper/')) {
    const caller = await verifyCaller(request);
    if (!caller.ok) return jsonResponse(caller.status, { error: caller.error });
  } else if (path.startsWith('/vision/') || path.startsWith('/clip-review/')) {
    const caller = await verifyCaller(request);
    if (!caller.ok) return jsonResponse(caller.status, { error: caller.error });
    if (!caller.staff) return jsonResponse(403, { error: 'STAFF_REQUIRED' });
  } else {
    return jsonResponse(404, { error: 'NOT_FOUND' });
  }

  const secret = getEnv('AI_WORKER_SECRET');
  if (!secret) return jsonResponse(503, { error: 'WORKER_SECRET_NOT_CONFIGURED' });

  const url = `${target}${path}${incoming.search}`;
  const headers = new Headers(request.headers);
  for (const name of [
    'host',
    'connection',
    'content-length',
    'accept-encoding',
    'authorization',
    'cookie',
    'x-vanta-worker-secret',
  ]) {
    headers.delete(name);
  }
  headers.set('ngrok-skip-browser-warning', 'true');
  headers.set('X-VANTA-WORKER-SECRET', secret);

  const init: EdgeRequestInit = {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : request.body,
    redirect: 'manual',
  };
  if (init.body) init.duplex = 'half';

  let upstream: Response;
  try {
    upstream = await fetch(url, init);
  } catch {
    return offlineResponse();
  }

  const responseHeaders = new Headers(upstream.headers);
  for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie']) {
    responseHeaders.delete(name);
  }
  responseHeaders.set('Cache-Control', 'no-store');
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}

export const config = PATH_CONFIG;
