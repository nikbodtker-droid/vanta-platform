// Shared Twitch Helix + EventSub helpers for VANTA Edge Functions (Deno).
// All calls use an app access token (grant_type=client_credentials).
// Secrets: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_WEBHOOK_SECRET.
// Optional: TWITCH_EVENTSUB_CALLBACK_URL overrides the webhook callback URL.

const TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const HELIX_BASE = 'https://api.twitch.tv/helix';

export interface TwitchConfig {
  clientId: string;
  clientSecret: string;
}

export class TwitchApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'TwitchApiError';
    this.status = status;
  }
}

export function twitchConfig(): TwitchConfig | null {
  const clientId = Deno.env.get('TWITCH_CLIENT_ID');
  const clientSecret = Deno.env.get('TWITCH_CLIENT_SECRET');
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** EventSub signing secret (new secret name first, legacy name as fallback). */
export function webhookSecret(): string | null {
  return Deno.env.get('TWITCH_WEBHOOK_SECRET') ?? Deno.env.get('TWITCH_EVENTSUB_SECRET') ?? null;
}

/** Public callback URL Twitch posts notifications to. */
export function eventSubCallbackUrl(): string {
  const override = Deno.env.get('TWITCH_EVENTSUB_CALLBACK_URL');
  if (override) return override;
  const base = (Deno.env.get('SUPABASE_URL') ?? '').replace(/\/+$/, '');
  return `${base}/functions/v1/twitch-eventsub-webhook`;
}

let cachedToken: { token: string; expiresAt: number; key: string } | null = null;

export async function appAccessToken(cfg: TwitchConfig | null = twitchConfig()): Promise<string> {
  if (!cfg) throw new TwitchApiError(500, 'TWITCH_NOT_CONFIGURED');
  const key = `${cfg.clientId}:${cfg.clientSecret.slice(0, 8)}`;
  if (cachedToken && cachedToken.key === key && cachedToken.expiresAt > Date.now() + 60_000) {
    return cachedToken.token;
  }
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'client_credentials',
    }),
  });
  if (!response.ok) throw new TwitchApiError(response.status, `twitch_token_failed: ${response.status}`);
  const data = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new TwitchApiError(502, 'twitch_token_missing');
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + (typeof data.expires_in === 'number' ? data.expires_in : 3600) * 1000,
    key,
  };
  return data.access_token;
}

interface HelixResult<T> {
  status: number;
  ok: boolean;
  data: T;
}

async function helixOnce<T>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: { params?: Record<string, string>; body?: unknown },
  cfg: TwitchConfig,
): Promise<HelixResult<T>> {
  const token = await appAccessToken(cfg);
  const search = options.params ? `?${new URLSearchParams(options.params).toString()}` : '';
  const response = await fetch(`${HELIX_BASE}${path}${search}`, {
    method,
    headers: {
      'Client-Id': cfg.clientId,
      Authorization: `Bearer ${token}`,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  if (response.status === 204) return { status: 204, ok: true, data: {} as T };
  const text = await response.text();
  let data: unknown = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  return { status: response.status, ok: response.ok, data: data as T };
}

/** Helix request with one automatic retry when the cached app token expired. */
export async function helixRequest<T = Record<string, unknown>>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: { params?: Record<string, string>; body?: unknown } = {},
  cfg: TwitchConfig | null = twitchConfig(),
): Promise<HelixResult<T>> {
  if (!cfg) throw new TwitchApiError(500, 'TWITCH_NOT_CONFIGURED');
  const first = await helixOnce<T>(method, path, options, cfg);
  if (first.status !== 401) return first;
  cachedToken = null;
  return helixOnce<T>(method, path, options, cfg);
}

/* ------------------------------------------------------------------ */
/* Typed Helix endpoints                                               */
/* ------------------------------------------------------------------ */

export interface HelixUser {
  id: string;
  login: string;
  display_name: string;
  broadcaster_type: string;
  created_at: string;
  profile_image_url: string;
}

export interface HelixStream {
  id: string;
  user_id: string;
  user_login: string;
  user_name: string;
  game_name: string;
  title: string;
  started_at: string;
  type: string;
}

export interface HelixVideo {
  id: string;
  stream_id: string | null;
  user_id: string;
  user_login?: string;
  url: string;
  title: string;
  created_at: string;
  published_at: string;
  duration: string;
  viewable?: string;
  type: string;
  muted_segments?: Array<{ duration: number; offset: number }> | null;
}

export async function getTwitchUserById(id: string, cfg: TwitchConfig | null = twitchConfig()): Promise<HelixUser | null> {
  const res = await helixRequest<{ data?: HelixUser[] }>('GET', '/users', { params: { id } }, cfg);
  if (!res.ok) throw new TwitchApiError(res.status, `twitch_users_failed: ${res.status}`);
  return res.data.data?.[0] ?? null;
}

export async function getTwitchUserByLogin(login: string, cfg: TwitchConfig | null = twitchConfig()): Promise<HelixUser | null> {
  const res = await helixRequest<{ data?: HelixUser[] }>('GET', '/users', { params: { login: login.toLowerCase() } }, cfg);
  if (!res.ok) throw new TwitchApiError(res.status, `twitch_users_failed: ${res.status}`);
  return res.data.data?.[0] ?? null;
}

/** Current live stream for a broadcaster, or null when the channel is offline. */
export async function getTwitchStreamByUserId(userId: string, cfg: TwitchConfig | null = twitchConfig()): Promise<HelixStream | null> {
  const res = await helixRequest<{ data?: HelixStream[] }>('GET', '/streams', { params: { user_id: userId } }, cfg);
  if (!res.ok) throw new TwitchApiError(res.status, `twitch_streams_failed: ${res.status}`);
  const stream = res.data.data?.[0] ?? null;
  if (!stream || (stream.type && stream.type !== 'live')) return null;
  return stream;
}

/** Most recent archive VODs for a broadcaster (newest first, up to 5). */
export async function listArchiveVideos(userId: string, cfg: TwitchConfig | null = twitchConfig()): Promise<HelixVideo[]> {
  const res = await helixRequest<{ data?: HelixVideo[] }>(
    'GET',
    '/videos',
    { params: { user_id: userId, type: 'archive', first: '5' } },
    cfg,
  );
  if (!res.ok) throw new TwitchApiError(res.status, `twitch_videos_failed: ${res.status}`);
  return res.data.data ?? [];
}

/** Single VOD lookup by id (includes muted_segments when Twitch reports them). */
export async function getTwitchVideoById(videoId: string, cfg: TwitchConfig | null = twitchConfig()): Promise<HelixVideo | null> {
  const res = await helixRequest<{ data?: HelixVideo[] }>('GET', '/videos', { params: { id: videoId } }, cfg);
  if (!res.ok) throw new TwitchApiError(res.status, `twitch_videos_failed: ${res.status}`);
  return res.data.data?.[0] ?? null;
}

/* ------------------------------------------------------------------ */
/* EventSub                                                            */
/* ------------------------------------------------------------------ */

interface EventSubSubscription {
  id: string;
  status: string;
  type: string;
  condition?: Record<string, string>;
  transport?: { method?: string; callback?: string };
}

/**
 * EventSub ids this request created (not reused) that are not referenced by the
 * live match row. Used when a Ready request loses the start race: it must clean
 * up its own new subscriptions but never delete an id the winner already stored.
 */
export function subscriptionsToCleanup(
  subscriptions: Record<'p1' | 'p2', string | null>,
  reused: Record<'p1' | 'p2', boolean>,
  keep: Array<string | null | undefined> = [],
): string[] {
  const keepSet = new Set(keep.filter((id): id is string => typeof id === 'string' && id.length > 0));
  const ids: string[] = [];
  for (const key of ['p1', 'p2'] as const) {
    const id = subscriptions[key];
    if (id && !reused[key] && !keepSet.has(id)) ids.push(id);
  }
  return ids;
}

/**
 * Subscribe to stream.offline for one broadcaster with a webhook transport.
 * If Twitch says the subscription already exists (409), the enabled matching
 * subscription is reused so finished matches never stack duplicates.
 */
export async function createStreamOfflineSubscription(
  broadcasterId: string,
  cfg: TwitchConfig | null = twitchConfig(),
): Promise<{ id: string; reused: boolean }> {
  const secret = webhookSecret();
  if (!cfg || !secret) throw new TwitchApiError(500, 'TWITCH_EVENTSUB_NOT_CONFIGURED');
  const callback = eventSubCallbackUrl();
  const res = await helixRequest<{
    data?: Array<{ id: string }>;
    error?: string;
    message?: string;
  }>(
    'POST',
    '/eventsub/subscriptions',
    {
      body: {
        type: 'stream.offline',
        version: '1',
        condition: { broadcaster_user_id: broadcasterId },
        transport: { method: 'webhook', callback, secret },
      },
    },
    cfg,
  );
  const createdId = res.data.data?.[0]?.id;
  if (res.ok && createdId) return { id: createdId, reused: false };

  if (res.status === 409) {
    // Twitch: a subscription with the same type, condition and callback already
    // exists and is enabled or pending verification. The error message carries
    // the existing subscription's id; fall back to listing enabled subscriptions.
    const messageId = (res.data.message ?? '').trim();
    if (/^[a-z0-9-]{8,64}$/i.test(messageId)) return { id: messageId, reused: true };
    const existing = await helixRequest<{ data?: EventSubSubscription[] }>(
      'GET',
      '/eventsub/subscriptions',
      { params: { type: 'stream.offline' } },
      cfg,
    );
    const match = (existing.data.data ?? []).find(
      (sub) =>
        (sub.status === 'enabled' || sub.status === 'webhook_callback_verification_pending') &&
        sub.condition?.broadcaster_user_id === broadcasterId &&
        sub.transport?.callback === callback,
    );
    if (match?.id) return { id: match.id, reused: true };
  }
  throw new TwitchApiError(res.status, res.data.message || res.data.error || `eventsub_subscribe_failed: ${res.status}`);
}

/** Delete one EventSub subscription; missing subscriptions are treated as cleaned. */
export async function deleteEventSubSubscription(id: string, cfg: TwitchConfig | null = twitchConfig()): Promise<boolean> {
  if (!cfg) throw new TwitchApiError(500, 'TWITCH_NOT_CONFIGURED');
  const res = await helixRequest<Record<string, unknown>>('DELETE', '/eventsub/subscriptions', { params: { id } }, cfg);
  if (res.ok || res.status === 404) return true;
  throw new TwitchApiError(res.status, `eventsub_delete_failed: ${res.status}`);
}

/* ------------------------------------------------------------------ */
/* VOD timestamp helpers                                               */
/* ------------------------------------------------------------------ */

/** Seconds -> Twitch VOD jump format: XhYmZs (e.g. 2h15m30s). */
export function formatTwitchOffset(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h${m}m${s}s`;
}

/** Parse a Helix duration / jump timestamp (`2h15m30s`, `1m5s`, `45s`) into seconds. */
export function parseTwitchDuration(value: string | null | undefined): number {
  if (!value) return 0;
  const match = value.trim().toLowerCase().match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

export function twitchVodTimestampUrl(vodUrl: string, seconds: number): string {
  const base = vodUrl.split('?')[0];
  return `${base}?t=${formatTwitchOffset(seconds)}`;
}
