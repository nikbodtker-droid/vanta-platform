import type {
  AccountKey,
  FormatScoreType,
  GameConfig,
  H2hFormat,
  PlatformId,
  Tiebreaker,
} from '../types';
import { ACCOUNT_META, FORMAT_META, GAME_META, PLATFORMS, type GameMeta } from '../data/games';
import { formatDate } from './format';
import { isBattleRoyaleGame } from './tournamentRules';

export type { FormatScoreType };

/* ------------------------------------------------------------------ */
/* Generated covers (for newly added games without a banner URL)       */
/* ------------------------------------------------------------------ */

export function makeCoverDataUri(name: string, accent = '#00f0ff'): string {
  const clean = (name || 'VA').replace(/[^a-zA-Z0-9 ]/g, '').trim();
  const initials = (clean
    .split(/\s+/)
    .map((word) => word[0])
    .join('')
    .slice(0, 3) || 'VA'
  ).toUpperCase();
  const safeName = (name || 'New Game').replace(/[<>&"']/g, '').slice(0, 28);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0d1424"/><stop offset="0.55" stop-color="#111a2e"/><stop offset="1" stop-color="${accent}" stop-opacity="0.55"/></linearGradient>
<pattern id="p" width="48" height="48" patternUnits="userSpaceOnUse"><path d="M48 0H0V48" fill="none" stroke="#ffffff" stroke-opacity="0.05"/></pattern>
</defs>
<rect width="1200" height="675" fill="url(#g)"/><rect width="1200" height="675" fill="url(#p)"/>
<circle cx="1010" cy="120" r="240" fill="${accent}" fill-opacity="0.16"/>
<text x="70" y="310" font-family="Space Grotesk, Arial, sans-serif" font-size="190" font-weight="700" fill="${accent}" fill-opacity="0.9">${initials}</text>
<text x="74" y="380" font-family="Space Grotesk, Arial, sans-serif" font-size="52" font-weight="700" fill="#eef4ff">${safeName}</text>
<text x="76" y="424" font-family="monospace" font-size="22" letter-spacing="6" fill="#8e9bb3">VANTA SKILL ARENA // CUSTOM ARENA</text>
</svg>`;
  const dataUri = encodeURIComponent(svg).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `data:image/svg+xml;charset=utf-8,${dataUri}`;
}

/** Fake-but-legible proof preview for evidence files uploaded in the sandbox. */
export function evidencePreviewUri(fileName: string, caption: string, accent = '#00f0ff'): string {
  const safeFile = fileName.replace(/[<>&"']/g, '').slice(0, 44);
  const safeCaption = caption.replace(/[<>&"']/g, '').slice(0, 56);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0a1322"/><stop offset="1" stop-color="#0c1c2c"/></linearGradient></defs>
<rect width="960" height="540" fill="url(#g)"/>
<rect x="24" y="24" width="912" height="492" rx="18" fill="none" stroke="${accent}" stroke-opacity="0.35" stroke-width="2"/>
<rect x="24" y="24" width="912" height="56" rx="18" fill="${accent}" fill-opacity="0.12"/>
<circle cx="60" cy="52" r="8" fill="#ff4560"/><circle cx="86" cy="52" r="8" fill="#ffb020"/><circle cx="112" cy="52" r="8" fill="#00e676"/>
<text x="150" y="59" font-family="monospace" font-size="20" fill="#cbd5e1">${safeFile}</text>
<text x="480" y="270" text-anchor="middle" font-family="Space Grotesk, Arial, sans-serif" font-size="62" font-weight="700" fill="#eef4ff">${safeCaption}</text>
<text x="480" y="322" text-anchor="middle" font-family="monospace" font-size="20" letter-spacing="4" fill="${accent}">UPLOADED PROOF // SANDBOX PREVIEW</text>
<text x="480" y="470" text-anchor="middle" font-family="monospace" font-size="18" fill="#61708a">VANTA EVIDENCE VIEWER · FILE STORED IN SUPABASE STORAGE BUCKET</text>
</svg>`;
  const dataUri = encodeURIComponent(svg).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `data:image/svg+xml;charset=utf-8,${dataUri}`;
}

/* ------------------------------------------------------------------ */
/* Games                                                               */
/* ------------------------------------------------------------------ */

export function gameArt(game: Pick<GameConfig, 'art' | 'shortName' | 'name' | 'accent'>): string {
  return game.art || makeCoverDataUri(game.shortName || game.name, game.accent);
}

/** Text-free accent backdrop for full-bleed hero areas that already carry their own copy. */
export function makeBackdropDataUri(accent = '#00f0ff'): string {
  const tint = accent || '#00f0ff';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
<defs>
<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0d1424"/><stop offset="0.55" stop-color="#111a2e"/><stop offset="1" stop-color="${tint}" stop-opacity="0.5"/></linearGradient>
<pattern id="p" width="48" height="48" patternUnits="userSpaceOnUse"><path d="M48 0H0V48" fill="none" stroke="#ffffff" stroke-opacity="0.05"/></pattern>
<radialGradient id="r" cx="0.82" cy="0.2" r="0.6"><stop offset="0" stop-color="${tint}" stop-opacity="0.34"/><stop offset="1" stop-color="${tint}" stop-opacity="0"/></radialGradient>
</defs>
<rect width="1200" height="675" fill="url(#g)"/><rect width="1200" height="675" fill="url(#p)"/><rect width="1200" height="675" fill="url(#r)"/>
<circle cx="1010" cy="120" r="240" fill="none" stroke="${tint}" stroke-opacity="0.22" stroke-width="2"/>
<circle cx="1010" cy="120" r="380" fill="none" stroke="${tint}" stroke-opacity="0.1" stroke-width="2"/>
</svg>`;
  const dataUri = encodeURIComponent(svg).replace(/\(/g, '%28').replace(/\)/g, '%29');
  return `data:image/svg+xml;charset=utf-8,${dataUri}`;
}

/**
 * Full-bleed hero art. `game.art` can already hold the generated SVG cover (see
 * gameArt / gameById); covers carry baked-in title text that clashes with hero
 * copy, so those are swapped for a clean text-free accent backdrop.
 */
export function gameHeroArt(game: Pick<GameConfig, 'art' | 'shortName' | 'name' | 'accent'>): string {
  const custom = game.art && !game.art.startsWith('data:image/svg+xml') ? game.art : '';
  return custom || makeBackdropDataUri(game.accent);
}

const FALLBACK_GAME: Omit<GameConfig, 'id'> = {
  name: 'Custom Game',
  shortName: 'Custom',
  slug: 'custom',
  genre: 'Arena',
  icon: '🎮',
  accent: '#00f0ff',
  art: '',
  platforms: [...PLATFORMS],
  gamertagType: 'activision',
  twitchCategoryId: '',
  status: 'active',
  queueBase: 300,
  restrictedTeams: [],
  restrictedTeamsEnabled: false,
  category: 'Custom',
  riskTier: 1,
  disclaimer: '',
  createdAt: 0,
  updatedAt: 0,
};

/** Find a game config by id. Falls back to built-in metadata so old records never crash. */
export function gameById(games: GameConfig[], id: string): GameConfig & GameMeta {
  const found = games.find((game) => game.id === id);
  if (found) {
    return { ...found, ...gameMetaFields(found), art: gameArt(found) };
  }
  const legacy = (GAME_META as Record<string, GameMeta>)[id];
  if (legacy) {
    return {
      ...FALLBACK_GAME,
      ...legacy,
      id,
      slug: id,
      icon: legacy.shortName.slice(0, 2).toUpperCase(),
      platforms: [...PLATFORMS],
      art: legacy.art,
      disclaimer: '',
      createdAt: 0,
      updatedAt: 0,
    };
  }
  return {
    ...FALLBACK_GAME,
    id,
    name: id.charAt(0).toUpperCase() + id.slice(1),
    shortName: id,
    slug: id,
    art: makeCoverDataUri(id, FALLBACK_GAME.accent),
  };
}

function gameMetaFields(game: GameConfig): GameMeta {
  return {
    id: game.id,
    name: game.name,
    shortName: game.shortName || game.name,
    genre: game.genre || 'Arena',
    accent: game.accent || '#00f0ff',
    art: gameArt(game),
  };
}

/** Group games by catalog category. Input order is kept; a missing category becomes "Custom". */
export function groupGamesByCategory<T extends { category?: string }>(
  games: T[],
): { category: string; games: T[] }[] {
  const groups: { category: string; games: T[] }[] = [];
  for (const game of games) {
    const category = game.category || 'Custom';
    const last = groups[groups.length - 1];
    if (last && last.category === category) last.games.push(game);
    else groups.push({ category, games: [game] });
  }
  return groups;
}

export function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'game'
  );
}

/* ------------------------------------------------------------------ */
/* H2H formats                                                         */
/* ------------------------------------------------------------------ */

export const ALL_TIEBREAKERS: Tiebreaker[] = [
  'Highest Damage',
  'Rematch',
  'Total Score',
  'Replay Review',
  'Best K/D',
  'Sudden Death',
];

export const FEE_TIER_MIN = 5;
export const FEE_TIER_MAX = 500;

const FORMAT_DEFAULTS = {
  entryFeeTiers: [5, 10, 25, 50, 100],
  matchTimerMins: 120,
  confirmTimerMins: 30,
  disputeWindowMins: 10,
  tiebreakers: ['Highest Damage', 'Rematch', 'Total Score'] as Tiebreaker[],
  defaultTiebreaker: 'Highest Damage' as Tiebreaker,
  isActive: true,
  updatedAt: 0,
};

/** Ordered rule pills, always an array (older stored formats may not have it yet). */
export function formatRulePills(format?: Pick<H2hFormat, 'rulePills'> | null): string[] {
  return Array.isArray(format?.rulePills) ? format.rulePills : [];
}

/** Official tiebreaker from the Owner-configured game/format rulebook. Never a player choice. */
export function officialTiebreaker(format?: Pick<H2hFormat, 'defaultTiebreaker'> | null): Tiebreaker {
  return format?.defaultTiebreaker ?? 'Total Score';
}

/** Clamp a team size to 1–6 players per side. */
export function clampTeamSize(size: unknown): number {
  return Math.min(6, Math.max(1, Math.trunc(Number(size) || 1)));
}

/** Team sizes a format supports (1–6 players per side); always includes the default teamSize. */
export function formatTeamSizes(format?: Pick<H2hFormat, 'teamSize' | 'teamSizes'> | null): number[] {
  const raw = Array.isArray(format?.teamSizes) && format.teamSizes.length > 0 ? format.teamSizes : [];
  const sizes = Array.from(
    new Set([...raw.map((size) => clampTeamSize(size)), clampTeamSize(format?.teamSize ?? 1)]),
  ).sort((a, b) => a - b);
  return sizes.length > 0 ? sizes : [1];
}

/**
 * Badge pill with its leading size prefix (e.g. "1V1 S&D") following the chosen team size.
 * Only formats that allow more than one team size rewrite the prefix; single-size badges stay as typed.
 */
export function formatBadgeFor(
  badge: string | undefined,
  teamSize: number | undefined,
  sizes?: number[] | null,
): string {
  const clean = (badge ?? '').trim();
  const allowed = formatTeamSizes({ teamSize: teamSize ?? 1, teamSizes: sizes && sizes.length > 0 ? sizes : undefined });
  if (allowed.length <= 1) return clean;
  const size = clampTeamSize(teamSize);
  return clean.replace(/^\d+\s*V\s*\d+/i, `${size}V${size}`);
}

/** Badge pill for a format card (empty string when the owner did not set one). */
export function formatBadge(format?: Pick<H2hFormat, 'badge' | 'teamSize' | 'teamSizes'> | null): string {
  return formatBadgeFor(format?.badge, format?.teamSize ?? 1, format?.teamSizes);
}

export interface FormatMetaView {
  label: string;
  short: string;
  team: string;
  description: string;
  instruction: string;
  scoreType: FormatScoreType;
}

/** Legacy fallback format definition for old records or missing config. */
export function fallbackFormat(gameId: string, name: string): H2hFormat {
  const legacy = (FORMAT_META as Record<string, { label: string; description: string; instruction: string; team: string }>)[name];
  const battleRoyale = isBattleRoyaleGame(gameId);
  const scoreType: FormatScoreType = battleRoyale ? 'kill-race' : /direct/i.test(name) ? 'direct' : 'kill-race';
  const teamSize = /2v2|squad|duos/i.test(name) && !/^1v1/i.test(name) ? 2 : 1;
  return {
    id: `${gameId}:${slugify(name)}`,
    gameId,
    name,
    badge: '',
    rulePills: battleRoyale ? ['Most kills wins'] : [],
    supportsRestrictedTeams: false,
    sortOrder: 999,
    teamSize,
    teamSizes: [teamSize],
    scoreType,
    description: battleRoyale
      ? `${name} — Battle Royale H2H Kill Race. Highest kills wins.`
      : legacy?.description ?? `${name} head-to-head match. Highest score when the match ends wins.`,
    entryFeeTiers: [...FORMAT_DEFAULTS.entryFeeTiers],
    matchTimerMins: FORMAT_DEFAULTS.matchTimerMins,
    confirmTimerMins: FORMAT_DEFAULTS.confirmTimerMins,
    disputeWindowMins: FORMAT_DEFAULTS.disputeWindowMins,
    tiebreakers: [...FORMAT_DEFAULTS.tiebreakers],
    defaultTiebreaker: scoreType === 'direct' ? 'Total Score' : 'Highest Damage',
    partyUpInstructions:
      legacy?.instruction ??
      'Add your opponent on the platform listed on the match room, then join the same lobby before the timer starts.',
    isActive: true,
    updatedAt: 0,
  };
}

export function formatsForGame(
  formats: H2hFormat[],
  gameId: string,
  includeInactive = false,
): H2hFormat[] {
  const byOrder = (a: H2hFormat, b: H2hFormat) =>
    (a.sortOrder ?? 999) - (b.sortOrder ?? 999) || a.name.localeCompare(b.name);
  const own = formats
    .filter((format) => format.gameId === gameId && (includeInactive || format.isActive))
    .sort(byOrder);
  if (own.length > 0) return own;
  const shared = formats
    .filter((format) => format.gameId === '*' && (includeInactive || format.isActive))
    .sort(byOrder);
  if (shared.length > 0) return shared;
  return ['1v1 Kill Race', '2v2 Kill Race', '1v1 Direct'].map((name) => fallbackFormat(gameId, name));
}

export function formatByName(
  formats: H2hFormat[],
  gameId: string,
  name: string,
): H2hFormat {
  return (
    formats.find((format) => format.gameId === gameId && format.name === name) ??
    formats.find((format) => format.name === name) ??
    fallbackFormat(gameId, name)
  );
}

export function formatMetaOf(format: H2hFormat): FormatMetaView {
  return {
    label: format.name,
    short: format.name,
    team: format.teamSize >= 2 ? 'Party' : 'Solo',
    description: format.description,
    instruction: format.partyUpInstructions,
    scoreType: format.scoreType,
  };
}

export function activeFormats(formats: H2hFormat[]): H2hFormat[] {
  return formats.filter((format) => format.isActive);
}

/* ------------------------------------------------------------------ */
/* Ordinals & helpers                                                  */
/* ------------------------------------------------------------------ */

export function ordinal(value: number): string {
  const n = Math.max(1, Math.round(value));
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export const ACCOUNT_OPTIONS: AccountKey[] = Object.keys(ACCOUNT_META) as AccountKey[];
export const PLATFORM_OPTIONS: PlatformId[] = [...PLATFORMS];

export function formatTimestamp(value: number): string {
  return formatDate(value);
}
