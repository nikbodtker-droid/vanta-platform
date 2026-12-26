/** Twitch helpers shared by Live Match Room, Scouting Cards and admin dispute tickets. */

export interface TwitchIdentity {
  username?: string | null;
  twitchHandle?: string | null;
}

/** Linked handle (without the twitch.tv/ prefix); falls back to the username. */
export function twitchHandleFor(player?: TwitchIdentity | null): string {
  const raw = (player?.twitchHandle || player?.username || 'vanta').replace(/[^a-zA-Z0-9_]/g, '');
  return raw || 'vanta';
}

/** Canonical channel URL: https://www.twitch.tv/<handle> */
export function twitchChannelUrl(handle: string): string {
  return `https://www.twitch.tv/${encodeURIComponent(handle)}`;
}

/** Clickable Twitch VOD jump link: <vodUrl>?t=XhYmZs (or the plain VOD URL when no offset is saved). */
export function twitchVodJumpUrl(vodUrl: string | null | undefined, timestamp: string | null | undefined): string | null {
  const clean = (vodUrl ?? '').trim();
  if (!clean) return null;
  const offset = (timestamp ?? '').trim();
  if (!offset) return clean;
  return `${clean.split('?')[0]}?t=${encodeURIComponent(offset)}`;
}

/** How long Twitch keeps archive VODs: 60 days for Affiliate/Partner, 7 days for standard accounts. */
export function twitchVodRetentionDays(broadcasterType?: string | null): number {
  const type = (broadcasterType ?? '').toLowerCase();
  return type === 'affiliate' || type === 'partner' ? 60 : 7;
}

/** Friendly label for profiles.twitch_broadcaster_type. */
export function twitchBroadcasterTypeLabel(broadcasterType?: string | null): string {
  const type = (broadcasterType ?? '').toLowerCase();
  if (type === 'partner') return 'Twitch Partner';
  if (type === 'affiliate') return 'Twitch Affiliate';
  return 'Standard Twitch account';
}

/** Seconds -> XhYmZs (same format Twitch uses for ?t= jump links and VOD durations). */
export function formatTwitchJumpOffset(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h${m}m${s}s`;
}

/** Parse XhYmZs / 1m5s / 45s into seconds (0 when empty or invalid). */
export function parseTwitchJumpOffset(value?: string | null): number {
  if (!value) return 0;
  const match = value.trim().toLowerCase().match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) return 0;
  return Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
}

/* ------------------------------------------------------------------ */
/* Embed options + parent domain handling                              */
/* ------------------------------------------------------------------ */

export interface TwitchEmbedOptions {
  /** Start playback as soon as the player loads (Twitch requires muted for autoplay). */
  autoplay?: boolean;
  muted?: boolean;
  /**
   * Domain(s) that embed the player (Twitch `parent` param, required by Twitch).
   * Defaults to window.location.hostname. Accepts an array or a comma/space list.
   */
  parent?: string | string[] | null;
  /** Start offset in seconds for VODs / highlights (Twitch `time` param). */
  timeSeconds?: number;
}

/** Valid Twitch `parent` domains from free text (accepts full URLs, comma or space lists). */
export function normalizeTwitchParents(input?: string | string[] | null): string[] {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[,\s]+/) : [];
  const cleaned = list
    .map((value) =>
      value
        .trim()
        .toLowerCase()
        .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
        .replace(/\/.*$/, '')
        .replace(/:\d+$/, '')
        .replace(/[^a-z0-9.-]/g, ''),
    )
    .filter(
      (value) =>
        value.length > 0 &&
        !value.startsWith('.') &&
        !value.startsWith('-') &&
        !value.endsWith('.') &&
        (value.includes('.') || value === 'localhost'),
    );
  return Array.from(new Set(cleaned));
}

/** Parent domains used in the embed URL: the override when valid, else window.location.hostname. */
export function twitchParentsFor(parent?: string | string[] | null): string[] {
  const override = normalizeTwitchParents(parent);
  if (override.length > 0) return override;
  const host =
    typeof window !== 'undefined' && window.location.hostname ? window.location.hostname.toLowerCase() : 'localhost';
  return [host];
}

/** Twitch VOD `time` param format: 1h2m3s. */
export function formatTwitchTime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}h${m}m${s}s`;
}

function buildEmbedUrl(params: Record<string, string>, options: TwitchEmbedOptions = {}): string {
  const search = new URLSearchParams(params);
  twitchParentsFor(options.parent).forEach((parent) => search.append('parent', parent));
  search.set('autoplay', String(options.autoplay ?? false));
  if (options.muted) search.set('muted', 'true');
  if (typeof options.timeSeconds === 'number' && options.timeSeconds > 0) {
    search.set('time', formatTwitchTime(options.timeSeconds));
  }
  return `https://player.twitch.tv/?${search.toString()}`;
}

/** Embeddable live player URL with the required parent domain. */
export function twitchStreamEmbedUrl(handle: string, options: TwitchEmbedOptions = {}): string {
  return buildEmbedUrl({ channel: handle }, { ...options, timeSeconds: undefined });
}

/** Embeddable recorded VOD / highlight player URL (`?video=<id>` + required parent domain). */
export function twitchVodEmbedUrl(videoId: string, options: TwitchEmbedOptions = {}): string {
  return buildEmbedUrl({ video: videoId }, options);
}

/** Embeddable clip player URL (`?clip=<slug>` + required parent domain). */
export function twitchClipEmbedUrl(slug: string, options: TwitchEmbedOptions = {}): string {
  return buildEmbedUrl({ clip: slug }, { ...options, timeSeconds: undefined });
}

/* ------------------------------------------------------------------ */
/* Smart link parser: live channels, VODs / highlights and clips       */
/* ------------------------------------------------------------------ */

export type TwitchSource =
  | { kind: 'live'; channel: string; url: string }
  | { kind: 'vod'; videoId: string; url: string; startSeconds?: number }
  | { kind: 'clip'; slug: string; url: string };

const TWITCH_CHANNEL_RE = /^[A-Za-z0-9_]{2,25}$/;
const TWITCH_CLIP_RE = /^[A-Za-z0-9_-]{3,100}$/;
const TWITCH_RAW_VOD_RE = /^\d{5,}$/;
const TWITCH_RESERVED_PATHS = new Set([
  'directory',
  'downloads',
  'settings',
  'inventory',
  'wallet',
  'turbo',
  'subscriptions',
  'search',
  'p',
  'products',
  'jobs',
  'team',
  'store',
  'prime',
  'drops',
  'following',
  'friends',
  'messages',
  'notifications',
  'channel',
  'video',
  'videos',
  'v',
  'clip',
  'clips',
  'popout',
  'moderator',
  'dashboard',
  'security',
  'legal',
  'policies',
  'about',
]);

function liveSource(channel: string): TwitchSource {
  const clean = channel.toLowerCase();
  return { kind: 'live', channel: clean, url: `https://www.twitch.tv/${clean}` };
}

/** Parse a Twitch VOD `t` / `time` value: `10m0s`, `1h2m3s` or plain seconds. */
function parseTwitchStartSeconds(raw: string | null | undefined): number | undefined {
  const input = (raw ?? '').trim().toLowerCase();
  if (!input) return undefined;
  if (/^\d+$/.test(input)) {
    const seconds = Number.parseInt(input, 10);
    return seconds > 0 ? seconds : undefined;
  }
  const match = input.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!match || (!match[1] && !match[2] && !match[3])) return undefined;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return seconds > 0 ? seconds : undefined;
}

function vodSource(videoId: string, startSeconds?: number): TwitchSource {
  const url = `https://www.twitch.tv/videos/${videoId}`;
  return startSeconds && startSeconds > 0
    ? { kind: 'vod', videoId, url, startSeconds }
    : { kind: 'vod', videoId, url };
}

function clipSource(slug: string): TwitchSource {
  return { kind: 'clip', slug, url: `https://clips.twitch.tv/${slug}` };
}

/**
 * Parse a pasted Twitch link or raw username / ID:
 *  - https://www.twitch.tv/<channel> (or just `<channel>`) → live channel
 *  - https://www.twitch.tv/videos/<id>, player.twitch.tv/?video=<id> (or raw numeric ID) → recorded VOD / highlight
 *  - https://clips.twitch.tv/<slug>, twitch.tv/<channel>/clip/<slug> (or player.twitch.tv/?clip=<slug>) → clip
 * Returns null when the input is not a usable Twitch source.
 */
export function parseTwitchSource(raw: string): TwitchSource | null {
  const input = raw.trim();
  if (!input) return null;

  // Raw numeric VOD / highlight ID.
  if (TWITCH_RAW_VOD_RE.test(input)) return vodSource(input);

  // Raw channel username (pasted without https://twitch.tv/).
  if (TWITCH_CHANNEL_RE.test(input) && !input.includes('.') && !TWITCH_RESERVED_PATHS.has(input.toLowerCase())) {
    return liveSource(input);
  }

  // Full URL, or a protocol-less twitch.tv link.
  let candidate = input;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    if (/^(www\.|m\.|player\.|clips\.|go\.)?twitch\.tv(\/|$)/i.test(candidate)) candidate = `https://${candidate}`;
    else return null;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;

  const host = url.hostname.toLowerCase().replace(/^(www|m|go)\./, '');
  const segments = url.pathname.split('/').filter(Boolean);

  if (host === 'player.twitch.tv') {
    const video = url.searchParams.get('video') ?? '';
    const startSeconds = parseTwitchStartSeconds(
      url.searchParams.get('time') ?? url.searchParams.get('t'),
    );
    if (TWITCH_RAW_VOD_RE.test(video)) return vodSource(video, startSeconds);
    const channel = url.searchParams.get('channel') ?? '';
    if (TWITCH_CHANNEL_RE.test(channel)) return liveSource(channel);
    const clip = url.searchParams.get('clip') ?? '';
    if (TWITCH_CLIP_RE.test(clip)) return clipSource(clip);
    return null;
  }

  if (host === 'clips.twitch.tv') {
    // clips.twitch.tv/embed?clip=<slug>&parent=<host> (embed URL) or clips.twitch.tv/<slug>
    const slug = segments[0]?.toLowerCase() === 'embed' ? url.searchParams.get('clip') ?? '' : segments[0] ?? '';
    return TWITCH_CLIP_RE.test(slug) ? clipSource(slug) : null;
  }

  if (host !== 'twitch.tv') return null;

  // /videos/<id>, /video/<id>, /v/<id>
  if (
    ['videos', 'video', 'v'].includes(segments[0]?.toLowerCase() ?? '') &&
    segments[1] &&
    /^\d+$/.test(segments[1])
  ) {
    return vodSource(
      segments[1],
      parseTwitchStartSeconds(url.searchParams.get('t') ?? url.searchParams.get('time')),
    );
  }
  // /popout/<channel>/chat
  if (segments[0]?.toLowerCase() === 'popout' && segments[1] && TWITCH_CHANNEL_RE.test(segments[1])) {
    return liveSource(segments[1]);
  }
  // /<channel>/clip/<slug>
  if (segments[1]?.toLowerCase() === 'clip' && segments[2] && TWITCH_CLIP_RE.test(segments[2])) {
    return clipSource(segments[2]);
  }
  // /<channel>/videos/<id> (channel video links) and /<channel>/video/<id>
  if (
    ['videos', 'video', 'v'].includes(segments[1]?.toLowerCase() ?? '') &&
    segments[2] &&
    /^\d+$/.test(segments[2])
  ) {
    return vodSource(
      segments[2],
      parseTwitchStartSeconds(url.searchParams.get('t') ?? url.searchParams.get('time')),
    );
  }
  // /<channel> (plus optional sub-paths such as /home, /about, /schedule)
  const first = segments[0] ?? '';
  if (first && TWITCH_CHANNEL_RE.test(first) && !TWITCH_RESERVED_PATHS.has(first.toLowerCase())) {
    return liveSource(first);
  }
  return null;
}

/** Parsed start offset in seconds for VOD / highlight sources (`?t=1h2m3s` or `?t=600`); other sources return 0. */
export function twitchSourceStartSeconds(source: TwitchSource | null | undefined): number {
  return source && source.kind === 'vod' && source.startSeconds && source.startSeconds > 0
    ? source.startSeconds
    : 0;
}

/** Source-type label used by the AI Stream Sandbox and match views: LIVE CHANNEL / RECORDED VOD (ID: …). */
export function twitchSourceLabel(source: TwitchSource | null): string {
  if (!source) return 'NO SOURCE';
  if (source.kind === 'live') return 'LIVE CHANNEL';
  if (source.kind === 'vod') return `RECORDED VOD (ID: ${source.videoId})`;
  return `RECORDED CLIP (Slug: ${source.slug})`;
}

/** The query parameter the Twitch embed uses for this source: ?channel= / ?video= / ?clip=. */
export function twitchSourceEmbedParam(source: TwitchSource): string {
  if (source.kind === 'live') return `?channel=${source.channel}`;
  if (source.kind === 'vod') return `?video=${source.videoId}`;
  return `?clip=${source.slug}`;
}

/** Embeds the parsed source with the required parent domain. */
export function twitchSourceEmbedUrl(source: TwitchSource, options: TwitchEmbedOptions = {}): string {
  if (source.kind === 'live') return twitchStreamEmbedUrl(source.channel, options);
  if (source.kind === 'vod') return twitchVodEmbedUrl(source.videoId, options);
  return twitchClipEmbedUrl(source.slug, options);
}

/* ------------------------------------------------------------------ */
/* Optional VOD metadata lookup (same-origin /api/twitch-vod proxy)    */
/* ------------------------------------------------------------------ */

export interface TwitchVodInfo {
  id: string;
  /** Recorded length in seconds. */
  lengthSeconds: number;
  title: string | null;
  game: string | null;
}

const vodInfoCache = new Map<string, TwitchVodInfo>();

/**
 * Length and title for a recorded Twitch VOD, read through the same-origin /api/twitch-vod
 * helper (Vite dev/preview proxy -> Twitch GQL). Returns null when the lookup is unavailable
 * (static hosting, offline, private or removed VOD). Successful lookups are cached.
 */
export async function fetchTwitchVodInfo(videoId: string): Promise<TwitchVodInfo | null> {
  if (!/^\d{5,}$/.test(videoId)) return null;
  const cached = vodInfoCache.get(videoId);
  if (cached) return cached;
  try {
    const res = await fetch(`/api/twitch-vod?id=${encodeURIComponent(videoId)}`, {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as { id?: unknown; lengthSeconds?: unknown; title?: unknown; game?: unknown };
    if (typeof raw.lengthSeconds !== 'number' || !Number.isFinite(raw.lengthSeconds)) return null;
    const info: TwitchVodInfo = {
      id: typeof raw.id === 'string' && raw.id ? raw.id : videoId,
      lengthSeconds: Math.max(0, Math.round(raw.lengthSeconds)),
      title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null,
      game: typeof raw.game === 'string' && raw.game.trim() ? raw.game.trim() : null,
    };
    vodInfoCache.set(videoId, info);
    return info;
  } catch {
    return null;
  }
}
