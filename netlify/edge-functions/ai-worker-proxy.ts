// Same-origin proxy for the Python AI worker (RunPod primary + autoscaled pods).
// Keeps AI_WORKER_SECRET server-side and injects X-VANTA-WORKER-SECRET only after
// authorizing the caller. When SUPABASE_SERVICE_ROLE_KEY is configured, the proxy
// reads the live ai_worker_pods / ai_worker_controller registry and routes work
// across the primary pod plus healthy autoscaled pods.
//
// Sticky match routing:
//   * POST /start-wager and POST /stream/start claim one live pod for the match
//     and persist it in ai_worker_match_routes (server-only Supabase table).
//   * GET /wager/{id}?view=spectator (public watch) and
//     POST /wager/{id}/submit-scores (+ /lock-dispute) read the same route and
//     reach the pod that holds the in-memory wager.
//   * The proxy also keeps an in-memory copy, retries safe read requests on
//     offline pods or 404, and updates the stored route when a pod moves.
//   * Other routes: /vision/sessions/{id} is sticky by session id; staff
//     /gatekeeper/*, /clip-review/* and stateless /vision/* rotate across pods.
//
// Authorization:
//   * GET /wager/{id}?view=spectator, GET /health(z), POST /vision/eventsub: public
//   * /gatekeeper/*: any signed-in Supabase user (Test My Stream)
//   * /vision/*, /clip-review/*: active staff (owner / manager / support)
//   * /start-wager, /stream/start, /wager/{id}/submit-scores, /lock-dispute:
//     signed-in match participant, active staff, or service-role caller
//   * GET /wager/{id}?view=full stays forbidden on this public proxy
//
// Configure in Netlify: AI_VISION_WORKER_URL, AI_WORKER_SECRET,
// SUPABASE_SERVICE_ROLE_KEY, and the public Supabase URL/key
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
    '/start-wager',
    '/stream/start',
    '/healthz',
    '/health',
  ],
};

const STAFF_ROLES = new Set(['owner', 'manager', 'support']);
const AUTH_CACHE_TTL_MS = 60_000;
const AUTH_CACHE_MAX = 100;
const safeMatchIdPattern = /^[A-Za-z0-9._-]{1,80}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const authCache = new Map<string, { staff: boolean; role: string; userId: string; at: number }>();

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

interface WorkerTarget {
  id: string;
  base: string;
}

const POOL_CACHE_TTL_MS = 10_000;
const ROUTE_MEMORY_MAX = 500;
let poolCache: { key: string; at: number; targets: WorkerTarget[] } | null = null;
const routeMemory = new Map<string, string>();
let roundRobin = 0;

function serviceRoleKey(): string {
  return getEnv('SUPABASE_SERVICE_ROLE_KEY') || getEnv('SUPABASE_SERVICE_KEY');
}

function supabaseAuthConfig(): { url: string; key: string } | null {
  const url = (getEnv('SUPABASE_URL') || getEnv('VITE_SUPABASE_URL')).replace(/\/+$/, '');
  const key = getEnv('SUPABASE_ANON_KEY') || getEnv('VITE_SUPABASE_PUBLISHABLE_KEY');
  if (!url || !key) return null;
  return { url, key };
}

function targetBaseFromRow(row: Record<string, unknown>): string {
  const healthUrl = typeof row.health_url === 'string' ? normalizeTarget(row.health_url) : '';
  if (healthUrl) return healthUrl;
  const podId = typeof row.pod_id === 'string' ? row.pod_id.trim().toLowerCase() : '';
  if (!podId) return '';
  return `https://${podId}-8000.proxy.runpod.net`;
}

async function workerTargets(primaryBase: string): Promise<WorkerTarget[]> {
  const primary: WorkerTarget = { id: 'primary', base: primaryBase };
  const cfg = supabaseAuthConfig();
  const serviceKey = serviceRoleKey();
  if (!cfg || !serviceKey) return [primary];
  const cacheKey = `${cfg.url}|${primaryBase}`;
  if (poolCache && poolCache.key === cacheKey && Date.now() - poolCache.at < POOL_CACHE_TTL_MS) {
    return poolCache.targets.length > 0 ? poolCache.targets : [primary];
  }
  try {
    const headers = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      Accept: 'application/json',
    };
    const [podsRes, controllerRes] = await Promise.all([
      fetch(
        `${cfg.url}/rest/v1/ai_worker_pods?select=slot,pod_id,health_url,status,desired&status=eq.running&desired=eq.true&order=slot.asc`,
        { headers, signal: AbortSignal.timeout(2500) },
      ),
      fetch(`${cfg.url}/rest/v1/ai_worker_controller?id=eq.true&select=observed_state,desired_state`, {
        headers,
        signal: AbortSignal.timeout(2500),
      }),
    ]);
    if (!podsRes.ok || !controllerRes.ok) throw new Error('worker registry unavailable');
    const podRowsRaw = (await podsRes.json()) as unknown;
    const controllerRaw = (await controllerRes.json()) as unknown;
    const podRows = Array.isArray(podRowsRaw) ? (podRowsRaw as Array<Record<string, unknown>>) : [];
    const controller = Array.isArray(controllerRaw) && controllerRaw[0]
      ? (controllerRaw[0] as Record<string, unknown>)
      : null;
    const controllerState = String(controller?.observed_state ?? '');
    const primaryActive =
      controllerState === 'awake' ||
      controllerState === 'waking' ||
      String(controller?.desired_state ?? '') === 'awake';
    const targets: WorkerTarget[] = [];
    if (primaryActive || podRows.length === 0) targets.push(primary);
    const sortedRows = [...podRows].sort((a, b) => Number(a.slot ?? 0) - Number(b.slot ?? 0));
    for (const row of sortedRows) {
      const base = targetBaseFromRow(row);
      if (!base || base === primaryBase) continue;
      if (targets.some((target) => target.base === base)) continue;
      targets.push({ id: `scale-${String(row.slot ?? targets.length + 1)}`, base });
    }
    if (targets.length === 0) targets.push(primary);
    poolCache = { key: cacheKey, at: Date.now(), targets };
    return targets;
  } catch {
    // Fail closed to primary-only routing when the pod registry cannot be read.
    poolCache = { key: cacheKey, at: Date.now(), targets: [] };
    return [primary];
  }
}

function hashKey(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function rememberRoute(memoryKey: string, base: string): void {
  if (routeMemory.size >= ROUTE_MEMORY_MAX) {
    const oldest = routeMemory.keys().next().value;
    if (typeof oldest === 'string') routeMemory.delete(oldest);
  }
  routeMemory.delete(memoryKey);
  routeMemory.set(memoryKey, base);
}

function routeHeaders(serviceKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    Accept: 'application/json',
    ...extra,
  };
}

/** Read a stored match route. Returns null when no service key exists or the read fails. */
async function fetchStoredRoute(matchId: string): Promise<string | null> {
  const cfg = supabaseAuthConfig();
  const serviceKey = serviceRoleKey();
  if (!cfg || !serviceKey) return null;
  try {
    const response = await fetch(
      `${cfg.url}/rest/v1/ai_worker_match_routes?match_id=eq.${encodeURIComponent(matchId)}&select=target_base&limit=1`,
      { headers: routeHeaders(serviceKey), signal: AbortSignal.timeout(2500) },
    );
    if (!response.ok) return null;
    const rows = (await response.json()) as unknown;
    if (!Array.isArray(rows) || !rows[0] || typeof rows[0] !== 'object') return null;
    const base = (rows[0] as Record<string, unknown>).target_base;
    return typeof base === 'string' && base.trim() ? base.trim() : null;
  } catch {
    return null;
  }
}

/** Insert or replace a match route after an accepted start or route discovery/failover. */
async function saveStoredRoute(matchId: string, base: string): Promise<boolean> {
  const cfg = supabaseAuthConfig();
  const serviceKey = serviceRoleKey();
  if (!cfg || !serviceKey) return false;
  try {
    const response = await fetch(`${cfg.url}/rest/v1/ai_worker_match_routes?on_conflict=match_id`, {
      method: 'POST',
      headers: routeHeaders(serviceKey, {
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      }),
      body: JSON.stringify({ match_id: matchId, target_base: base }),
      signal: AbortSignal.timeout(2500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function stickySessionKey(path: string): { memoryKey: string; lookupKey: string } | null {
  const segments = path.split('/').filter(Boolean);
  if (segments[0] === 'vision' && segments[1] === 'sessions' && segments[2]) {
    let decoded = segments[2];
    try {
      decoded = decodeURIComponent(segments[2]);
    } catch {
      // Keep raw segment for invalid percent-encoding.
    }
    return { memoryKey: `vision:${decoded}`, lookupKey: decoded };
  }
  return null;
}

type CallerCheck =
  | { ok: true; staff: boolean; role: string; userId: string | null; service: boolean }
  | { ok: false; status: number; error: string };

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyCaller(request: Request): Promise<CallerCheck> {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim() ?? '';
  if (!token) return { ok: false, status: 401, error: 'AUTH_REQUIRED' };

  const serviceKey = serviceRoleKey();
  if (serviceKey && constantTimeEqual(token, serviceKey)) {
    return { ok: true, staff: true, role: 'service', userId: null, service: true };
  }

  const cached = authCache.get(token);
  if (cached && Date.now() - cached.at < AUTH_CACHE_TTL_MS) {
    return { ok: true, staff: cached.staff, role: cached.role, userId: cached.userId, service: false };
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
  authCache.set(token, { staff, role, userId, at: Date.now() });
  return { ok: true, staff, role, userId, service: false };
}

/** Active staff and service callers pass. Players must be in the Supabase match row. */
async function authorizeMatchCaller(
  request: Request,
  caller: Extract<CallerCheck, { ok: true }>,
  matchId: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (caller.service || caller.staff) return { ok: true };
  if (!caller.userId) return { ok: false, status: 403, error: 'NOT_PARTICIPANT' };
  if (!uuidPattern.test(matchId)) return { ok: false, status: 403, error: 'NOT_PARTICIPANT' };
  const cfg = supabaseAuthConfig();
  if (!cfg) return { ok: false, status: 503, error: 'AUTH_NOT_CONFIGURED' };
  const header = request.headers.get('authorization') ?? '';
  const token = /^Bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() ?? '';
  try {
    const response = await fetch(
      `${cfg.url}/rest/v1/matches?id=eq.${encodeURIComponent(matchId)}&select=player_a,player_b,teammate1_id,teammate2_id`,
      {
        headers: { Authorization: `Bearer ${token}`, apikey: cfg.key, Accept: 'application/json' },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok) return { ok: false, status: 503, error: 'MATCH_LOOKUP_FAILED' };
    const rows = (await response.json()) as Array<Record<string, unknown>>;
    const row = Array.isArray(rows) ? rows[0] : null;
    if (!row) return { ok: false, status: 403, error: 'NOT_PARTICIPANT' };
    const participants = [row.player_a, row.player_b, row.teammate1_id, row.teammate2_id]
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.toLowerCase());
    if (participants.includes(caller.userId.toLowerCase())) return { ok: true };
    return { ok: false, status: 403, error: 'NOT_PARTICIPANT' };
  } catch {
    return { ok: false, status: 503, error: 'MATCH_LOOKUP_FAILED' };
  }
}

type RouteKind = 'none' | 'start' | 'wager';

export default async function handler(request: Request): Promise<Response> {
  const target = normalizeTarget(getEnv('AI_VISION_WORKER_URL') || getEnv('AI_REFEREE_URL'));
  if (!target) return offlineResponse();

  const incoming = new URL(request.url);
  const path = incoming.pathname;
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204 });

  let routeKind: RouteKind = 'none';
  let routeMatchId: string | null = null;
  let rawBody: string | null = null;

  // Route authorization BEFORE any worker call or secret injection.
  if (path === '/healthz' || path === '/health') {
    if (method !== 'GET') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
  } else if (path === '/vision/eventsub') {
    if (method !== 'POST' && method !== 'GET') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
    // Twitch signs EventSub with its own HMAC; the worker verifies TWITCH_EVENTSUB_SECRET.
  } else if (path === '/start-wager' || path === '/stream/start') {
    if (method !== 'POST') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
    rawBody = await request.text();
    let parsed: Record<string, unknown> = {};
    if (rawBody.trim()) {
      try {
        const value = JSON.parse(rawBody) as unknown;
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          return jsonResponse(400, { error: 'INVALID_JSON' });
        }
        parsed = value as Record<string, unknown>;
      } catch {
        return jsonResponse(400, { error: 'INVALID_JSON' });
      }
    }
    routeKind = 'start';
    const matchIdRaw = typeof parsed.match_id === 'string' ? parsed.match_id.trim() : '';
    if (matchIdRaw) {
      if (!safeMatchIdPattern.test(matchIdRaw) || matchIdRaw.includes('..')) {
        return jsonResponse(422, { error: 'INVALID_MATCH_ID' });
      }
      routeMatchId = matchIdRaw;
    }
    const caller = await verifyCaller(request);
    if (!caller.ok) return jsonResponse(caller.status, { error: caller.error });
    if (routeMatchId) {
      const authz = await authorizeMatchCaller(request, caller, routeMatchId);
      if (!authz.ok) return jsonResponse(authz.status, { error: authz.error });
    } else if (!caller.staff && !caller.service) {
      return jsonResponse(403, { error: 'MATCH_ID_REQUIRED' });
    }
  } else if (path.startsWith('/wager/')) {
    const watchMatch = /^\/wager\/([A-Za-z0-9._-]{1,80})$/.exec(path);
    const actionMatch = /^\/wager\/([A-Za-z0-9._-]{1,80})\/(submit-scores|lock-dispute)$/.exec(path);
    if (watchMatch) {
      // Public watch feed is read-only and spectator-sanitized only.
      if (method !== 'GET') return jsonResponse(403, { error: 'FORBIDDEN' });
      const views = incoming.searchParams.getAll('view');
      if (views.length !== 1 || views[0] !== 'spectator') {
        return jsonResponse(403, { error: 'SPECTATOR_VIEW_REQUIRED' });
      }
      routeKind = 'wager';
      routeMatchId = watchMatch[1];
    } else if (actionMatch) {
      if (method !== 'POST') return jsonResponse(405, { error: 'METHOD_NOT_ALLOWED' });
      routeKind = 'wager';
      routeMatchId = actionMatch[1];
      const caller = await verifyCaller(request);
      if (!caller.ok) return jsonResponse(caller.status, { error: caller.error });
      const authz = await authorizeMatchCaller(request, caller, actionMatch[1]);
      if (!authz.ok) return jsonResponse(authz.status, { error: authz.error });
      rawBody = await request.text();
    } else {
      return jsonResponse(403, { error: 'FORBIDDEN' });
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

  const targets = await workerTargets(target);
  let ordered: WorkerTarget[];
  let storedBaseKnown: string | null = null;

  if (routeKind !== 'none' && routeMatchId) {
    const memoryKey = `match:${routeMatchId}`;
    const desiredBase = routeMemory.get(memoryKey) ?? (await fetchStoredRoute(routeMatchId));
    const selected = desiredBase ? targets.find((item) => item.base === desiredBase) : null;
    if (selected) {
      storedBaseKnown = selected.base;
      rememberRoute(memoryKey, selected.base);
      ordered = [selected, ...targets.filter((item) => item.id !== selected.id)];
    } else {
      // No stored route yet (or its pod is gone): try the hashed pod first,
      // then the other live pods on capacity rejection / failover.
      const candidate = targets[hashKey(routeMatchId) % targets.length];
      ordered = [candidate, ...targets.filter((item) => item.id !== candidate.id)];
    }
  } else {
    const session = stickySessionKey(path);
    if (session) {
      const rememberedBase = routeMemory.get(session.memoryKey);
      const remembered = rememberedBase ? targets.find((item) => item.base === rememberedBase) : null;
      const selected =
        remembered ?? targets[hashKey(session.lookupKey) % targets.length];
      ordered = [selected, ...targets.filter((item) => item.id !== selected.id)];
    } else if (path === '/healthz' || path === '/health') {
      ordered = targets;
    } else {
      const selected = targets[roundRobin++ % targets.length];
      ordered = [selected, ...targets.filter((item) => item.id !== selected.id)];
    }
  }

  const safeRead = method === 'GET' || method === 'HEAD';
  const bufferedBody = rawBody;
  const upstreamSearch = routeKind === 'wager' && method === 'GET' ? '?view=spectator' : incoming.search;
  let upstream: Response | null = null;
  let upstreamIndex = -1;
  let startPayload: Record<string, unknown> | null = null;
  let startAccepted = false;

  const parseStartPayload = async (
    response: Response,
  ): Promise<{ accepted: boolean; rejected: boolean; payload: Record<string, unknown> | null }> => {
    if (routeKind !== 'start' || response.status < 200 || response.status >= 300) {
      return { accepted: false, rejected: false, payload: null };
    }
    try {
      const value = (await response.clone().json()) as unknown;
      const payload = value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
      const rejected =
        payload !== null &&
        (payload.accepted === false || payload.status === 'queue_full_manual_review');
      return { accepted: !rejected, rejected, payload };
    } catch {
      // Non-JSON 2xx responses from older workers are treated as accepted.
      return { accepted: true, rejected: false, payload: null };
    }
  };

  for (let index = 0; index < ordered.length; index += 1) {
    const url = `${ordered[index].base}${path}${upstreamSearch}`;
    const init: EdgeRequestInit = {
      method,
      headers,
      body:
        method === 'GET' || method === 'HEAD'
          ? undefined
          : bufferedBody !== null
            ? bufferedBody
            : request.body,
      redirect: 'manual',
    };
    if (init.body && typeof init.body !== 'string') init.duplex = 'half';
    const hasNext = index < ordered.length - 1;
    const canFailoverNotFound = routeKind === 'wager' || Boolean(stickySessionKey(path));
    try {
      const response = await fetch(url, init);
      const startResult = await parseStartPayload(response);
      const retryableOn5xx = (safeRead || bufferedBody !== null) &&
        (response.status === 502 || response.status === 503 || response.status === 504);
      const retryable =
        (routeKind === 'start' && startResult.rejected) ||
        retryableOn5xx ||
        (canFailoverNotFound && response.status === 404 && (safeRead || bufferedBody !== null));
      if (hasNext && retryable) {
        response.body?.cancel().catch(() => {});
        continue;
      }
      upstream = response;
      upstreamIndex = index;
      startPayload = startResult.payload;
      startAccepted = startResult.accepted;
      break;
    } catch {
      if (hasNext && (safeRead || bufferedBody !== null)) continue;
      return offlineResponse();
    }
  }
  if (!upstream) return offlineResponse();

  const servedBase = ordered[upstreamIndex]?.base ?? ordered[0].base;
  const upstreamOk = upstream.status >= 200 && upstream.status < 300;
  if (routeKind === 'wager' && routeMatchId && upstreamOk) {
    const memoryKey = `match:${routeMatchId}`;
    rememberRoute(memoryKey, servedBase);
    if (storedBaseKnown !== servedBase) {
      await saveStoredRoute(routeMatchId, servedBase);
    }
  }

  // Persist only an accepted start. The route points at the pod that actually
  // accepted the match, including a capacity failover from a full pod.
  if (routeKind === 'start' && upstreamOk && startAccepted) {
    const explicitId = routeMatchId ?? '';
    const generatedId =
      typeof startPayload?.match_id === 'string' ? startPayload.match_id.trim() : '';
    const matchIdToSave = explicitId || generatedId;
    if (matchIdToSave && safeMatchIdPattern.test(matchIdToSave) && !matchIdToSave.includes('..')) {
      rememberRoute(`match:${matchIdToSave}`, servedBase);
      await saveStoredRoute(matchIdToSave, servedBase);
    }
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
