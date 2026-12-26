import type {
  AppDatabase,
  ChatState,
  GameConfig,
  LfgKind,
  PlatformId,
  PrivateChatMessage,
  PublicChatMessage,
} from '../types';

/** Slow mode for all public game channels: one message every 3 seconds. */
export const PUBLIC_CHAT_SLOW_MODE_MS = 3000;
export const MAX_PUBLIC_CHAT_LENGTH = 400;
export const MAX_PRIVATE_CHAT_LENGTH = 600;
export const MAX_CHAT_IMAGE_BYTES = 350_000;
export const LFG_POST_COOLDOWN_MS = 3000;

export const LFG_INPUT_OPTIONS = [
  'PS5',
  'Xbox',
  'PC - Controller',
  'PC - Keyboard & Mouse',
  'Cross-Platform',
] as const;

export type LfgInputOption = (typeof LFG_INPUT_OPTIONS)[number];

export const LFG_WAGER_OPTIONS: Array<{ label: string; entryFee: number }> = [
  { label: '$5.00 Entry', entryFee: 5 },
  { label: '$10.00 Entry', entryFee: 10 },
  { label: '$25.00 Entry', entryFee: 25 },
  { label: '$50.00 Entry', entryFee: 50 },
  { label: 'Free / Tournament Practice', entryFee: 0 },
];

export const LFG_KIND_OPTIONS: Array<{ id: LfgKind; label: string; hint: string }> = [
  { id: 'challenge', label: 'Post Match / Challenge', hint: 'Find a 1v1 opponent or post a match challenge.' },
  { id: 'squad', label: 'Looking for Squad / Teammates', hint: 'Find a duo partner or tournament teammates.' },
];

export const CHAT_REPORT_REASONS = [
  'Harassment or hate speech',
  'Scam or off-platform payment attempt',
  'Spam or flooding',
  'Cheating or boosted stats',
  'Competitor advertising',
  'Other',
];

/* ------------------------------------------------------------------ */
/* Dynamic game channels                                               */
/* ------------------------------------------------------------------ */

export function activeChatGames(db: Pick<AppDatabase, 'games'>): GameConfig[] {
  return db.games.filter((game) => game.status === 'active');
}

export function channelSlug(game: Pick<GameConfig, 'slug'>): string {
  return `${game.slug}-chat`;
}

export function channelLabel(game: Pick<GameConfig, 'slug'>): string {
  return `#${channelSlug(game)}`;
}

export function gameForChannel(db: Pick<AppDatabase, 'games'>, channelId: string): GameConfig | null {
  const game = db.games.find((item) => item.id === channelId && item.status === 'active');
  return game ?? null;
}

function hashString(input: string): number {
  let hash = 0;
  for (let index = 0; index < input.length; index += 1) {
    hash = (hash * 31 + input.charCodeAt(index)) >>> 0;
  }
  return hash;
}

/**
 * Live-ish online count for a public channel. Base counts are seeded per game
 * and drift slightly every 15 seconds so the lobby feels alive. In the backend
 * this is replaced by a presence count over `public.presence`.
 */
export function onlineCountFor(
  game: Pick<GameConfig, 'id' | 'queueBase'>,
  chat: Pick<ChatState, 'onlineBaseByGame'>,
  now: number,
): number {
  const base =
    chat.onlineBaseByGame[game.id] ?? Math.max(24, Math.round(game.queueBase * 0.22));
  const bucket = Math.floor(now / 15000);
  const drift = ((hashString(game.id) + bucket) % 17) - 8;
  return Math.max(3, base + drift);
}

export function formatOnlineCount(count: number): string {
  return new Intl.NumberFormat('en-US').format(count);
}

/* ------------------------------------------------------------------ */
/* Public channel moderation                                           */
/* ------------------------------------------------------------------ */

const URL_PATTERN =
  /(https?:\/\/|www\.)|\b[a-z0-9-]+\.(com|net|org|gg|io|tv|me|co|link|xyz|ly|app|shop|site|ru|biz|info)\b/i;
const PAYMENT_PATTERN =
  /\b(cash\s?app|cashapp|venmo|pay\s?pal|paypal|zelle|apple\s?pay|google\s?pay|chime|wise)\b|\$[a-z][a-z0-9_]{1,20}\b/i;
const COMPETITOR_PATTERN =
  /\b(playerauctions|g2g|eldorado|gameflip|dmarket|playerup|fiverr|upwork|start\.gg|battlefy|faceit|esea|challengermode|gamersaloon|pawnlink|gamerpay|tradeit|playerboost|boostroyal|epicnpc|accsmarket)\b/i;

export const PUBLIC_CHAT_RULES = [
  '3-second slow mode',
  'No external links',
  'No CashApp / Venmo / PayPal handles',
  'No competitor site names',
];

export type PublicTextCheck = { ok: true; text: string } | { ok: false; error: string };

/** Anti-spam / anti-fraud filter for public game master channels. */
export function validatePublicChatText(raw: string): PublicTextCheck {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return { ok: false, error: 'Write a message before sending.' };
  if (text.length > MAX_PUBLIC_CHAT_LENGTH) {
    return { ok: false, error: `Keep public messages under ${MAX_PUBLIC_CHAT_LENGTH} characters.` };
  }
  if (PAYMENT_PATTERN.test(text)) {
    return {
      ok: false,
      error: 'Off-platform payment handles (CashApp, Venmo, PayPal) are blocked. Use the platform wallet and match rooms.',
    };
  }
  if (URL_PATTERN.test(text)) {
    return {
      ok: false,
      error: 'External links are blocked in public game chat. Share proof links inside your private match room.',
    };
  }
  if (COMPETITOR_PATTERN.test(text)) {
    return { ok: false, error: 'Competitor site names are not allowed in public game chat.' };
  }
  return { ok: true, text };
}

export type ChatRestriction = { type: 'banned' | 'muted'; until?: number; reason: string } | null;

/** Active ban or mute for a user across public game chats. */
export function publicChatRestriction(
  chat: Pick<ChatState, 'bans' | 'mutes'>,
  userId: string,
  now = Date.now(),
): ChatRestriction {
  const ban = chat.bans.find((item) => item.userId === userId);
  if (ban) return { type: 'banned', reason: ban.reason };
  const mute = chat.mutes.find((item) => item.userId === userId && item.mutedUntil > now);
  if (mute) return { type: 'muted', until: mute.mutedUntil, reason: mute.reason };
  return null;
}

/** Seconds left in public slow mode for the current user across all game channels. */
export function publicSlowModeLeft(
  messages: Pick<PublicChatMessage, 'authorId' | 'createdAt'>[],
  userId: string,
  now = Date.now(),
): number {
  const last = messages
    .filter((item) => item.authorId === userId)
    .reduce((latest, item) => Math.max(latest, item.createdAt), 0);
  return Math.max(0, Math.ceil((last + PUBLIC_CHAT_SLOW_MODE_MS - now) / 1000));
}

/* ------------------------------------------------------------------ */
/* LFG post helpers                                                    */
/* ------------------------------------------------------------------ */

export function lfgFormatOptions(db: Pick<AppDatabase, 'h2hFormats'>, gameId: string): string[] {
  const gameFormats = db.h2hFormats
    .filter((format) => format.gameId === gameId && format.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((format) => format.name);
  const generic = ['1v1 Kill Race', '2v2 Resurgence Duos', 'Looking for Duo Partner'];
  return Array.from(new Set([...gameFormats.slice(0, 8), ...generic]));
}

/** Automatic LFG kind: team/duo posts use "Join Squad", individual posts use "Accept Challenge". */
export function inferLfgKind(format: string, explicit?: LfgKind): LfgKind {
  if (explicit) return explicit;
  return /duo|squad|team|partner|2v2/i.test(format) ? 'squad' : 'challenge';
}

export function platformForLfgInput(
  game: Pick<GameConfig, 'platforms'>,
  input: string,
): { platform: PlatformId; platforms: PlatformId[] } {
  const cross: PlatformId = game.platforms.includes('Crossplay') ? 'Crossplay' : game.platforms[0] ?? 'Crossplay';
  if (input === 'Cross-Platform') {
    return { platform: cross, platforms: [cross] };
  }
  if (input === 'PS5') {
    const found = game.platforms.find((item) => /playstation/i.test(item)) ?? cross;
    return { platform: found, platforms: [found] };
  }
  if (input === 'Xbox') {
    const found = game.platforms.find((item) => /xbox/i.test(item)) ?? cross;
    return { platform: found, platforms: [found] };
  }
  const pc = game.platforms.find((item) => item === 'PC') ?? cross;
  return { platform: pc, platforms: [pc] };
}

/** Map an LFG format label onto the closest active format card for a game. */
export function resolveLfgFormat(
  db: Pick<AppDatabase, 'h2hFormats'>,
  gameId: string,
  requested: string,
) {
  const active = db.h2hFormats
    .filter((format) => format.gameId === gameId && format.isActive)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  if (active.length === 0) return null;
  const exact = active.find((format) => format.name.toLowerCase() === requested.toLowerCase());
  if (exact) return exact;
  const tokens = requested
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2 && !['looking', 'partner', 'for', 'duo'].includes(token));
  let best = active[0];
  let bestScore = -1;
  for (const format of active) {
    const name = format.name.toLowerCase();
    const score = tokens.reduce((sum, token) => sum + (name.includes(token) ? 1 : 0), 0);
    if (score > bestScore) {
      best = format;
      bestScore = score;
    }
  }
  return best;
}

/* ------------------------------------------------------------------ */
/* Private match-scoped rooms                                          */
/* ------------------------------------------------------------------ */

export function h2hRoomKey(matchId: string): string {
  return `h2h:${matchId}`;
}

export function tournamentRoomKey(tournamentId: string, bracketMatchId: string): string {
  return `tournament:${tournamentId}:${bracketMatchId}`;
}

export type MatchChatStatus = 'scheduled' | 'in_progress' | 'disputed' | 'completed' | 'canceled';

export function chatStatusLabel(status: MatchChatStatus): string {
  switch (status) {
    case 'in_progress':
      return 'In Progress';
    case 'disputed':
      return 'Disputed';
    case 'completed':
      return 'Completed';
    case 'canceled':
      return 'Canceled';
    default:
      return 'Not Started';
  }
}

export function chatStatusTone(status: MatchChatStatus): 'cyan' | 'crimson' | 'emerald' | 'violet' | 'neutral' | 'amber' {
  switch (status) {
    case 'in_progress':
      return 'cyan';
    case 'disputed':
      return 'amber';
    case 'completed':
      return 'emerald';
    case 'canceled':
      return 'violet';
    default:
      return 'neutral';
  }
}

export function isChatLocked(status: MatchChatStatus): boolean {
  return status === 'completed' || status === 'canceled';
}

export const MATCH_CHAT_LOCKED_MESSAGE = 'This match has ended. Chat is closed and read-only.';

const TWITCH_HOSTS = ['twitch.tv', 'www.twitch.tv', 'clips.twitch.tv', 'm.twitch.tv'];
const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'youtu.be', 'm.youtube.com', 'www.youtu.be', 'youtube-nocookie.com'];

export type ProofLinkCheck =
  | { ok: true; url: string; proofType: 'twitch' | 'youtube' }
  | { ok: false; error: string };

/** Only Twitch and YouTube links are accepted as match-chat proof links. */
export function validateProofLink(raw: string): ProofLinkCheck {
  const value = raw.trim();
  if (!value) return { ok: false, error: 'Paste a Twitch or YouTube link.' };
  let parsed: URL;
  try {
    parsed = new URL(value.startsWith('http') ? value : `https://${value}`);
  } catch {
    return { ok: false, error: 'Enter a valid Twitch or YouTube link.' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: 'Only http(s) proof links are allowed.' };
  }
  const host = parsed.hostname.toLowerCase();
  if (TWITCH_HOSTS.includes(host)) return { ok: true, url: parsed.toString(), proofType: 'twitch' };
  if (YOUTUBE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    return { ok: true, url: parsed.toString(), proofType: 'youtube' };
  }
  return { ok: false, error: 'Proof links must be Twitch or YouTube URLs.' };
}

/** Detect a Twitch/YouTube proof link inside a text message body. */
export function extractProofLink(text: string): { url: string; proofType: 'twitch' | 'youtube' } | null {
  const match = text.match(/https?:\/\/[^\s]+/i);
  if (!match) return null;
  const checked = validateProofLink(match[0]);
  return checked.ok ? { url: checked.url, proofType: checked.proofType } : null;
}

export function sortMessagesAsc<T extends { createdAt: number }>(messages: T[]): T[] {
  return [...messages].sort((a, b) => a.createdAt - b.createdAt);
}

export function privateMessagesFor(db: Pick<AppDatabase, 'chat'>, roomKey: string): PrivateChatMessage[] {
  return sortMessagesAsc(db.chat.privateMessages[roomKey] ?? []);
}

export function activeAdminFlagFor(db: Pick<AppDatabase, 'chat'>, roomKey: string) {
  return db.chat.adminFlags.find((flag) => flag.roomKey === roomKey && !flag.resolvedAt) ?? null;
}

export function systemMessage(
  roomKey: string,
  body: string,
  now = Date.now(),
  senderId = 'system',
): PrivateChatMessage {
  return {
    id: `pc_sys_${randomId()}`,
    roomKey,
    senderId,
    senderName: 'VANTA',
    senderRole: 'system',
    body,
    kind: 'system',
    createdAt: now,
  };
}

/** Append a system event to a private room immutably. */
export function withPrivateSystemMessage(
  db: AppDatabase,
  roomKey: string,
  body: string,
  now = Date.now(),
  senderId = 'system',
): AppDatabase {
  const existing = db.chat.privateMessages[roomKey] ?? [];
  return {
    ...db,
    chat: {
      ...db.chat,
      privateMessages: {
        ...db.chat.privateMessages,
        [roomKey]: [...existing, systemMessage(roomKey, body, now, senderId)],
      },
    },
  };
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export interface ChatActionResult {
  ok: boolean;
  error?: string;
  matchId?: string;
}
