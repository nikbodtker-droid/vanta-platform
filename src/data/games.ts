import type {
  TierName,
  GameId,
  PlatformId,
  MatchFormat,
  MatchmakingMode,
  TournamentDivision,
  AccountKey,
} from '../types';
import warzoneArt from '../assets/games/warzone.jpg';
import fortniteArt from '../assets/games/fortnite.jpg';
import fcArt from '../assets/games/fc.jpg';
import maddenArt from '../assets/games/madden.jpg';
import nba2kArt from '../assets/games/nba2k.jpg';
import mw4Art from '../assets/games/mw4.svg';
import bo7Art from '../assets/games/bo7.svg';
import bo6Art from '../assets/games/bo6.svg';
import codLegacyArt from '../assets/games/cod-legacy.svg';
import mlb26Art from '../assets/games/mlb26.svg';
import mlb25Art from '../assets/games/mlb25.svg';
import cfb27Art from '../assets/games/cfb27.svg';
import nhl27Art from '../assets/games/nhl27.svg';
import pga2k25Art from '../assets/games/pga2k25.svg';
import ufc6Art from '../assets/games/ufc6.svg';
import r6SiegeArt from '../assets/games/r6siege.svg';
import haloInfiniteArt from '../assets/games/halo-infinite.svg';
import gears5Art from '../assets/games/gears5.svg';
import rogueCompanyArt from '../assets/games/rogue-company.svg';
import arcRaidersArt from '../assets/games/arc-raiders.svg';
import marvelRivalsArt from '../assets/games/marvel-rivals.svg';
import overwatch2Art from '../assets/games/overwatch2.svg';
import apexArt from '../assets/games/apex.svg';
import pubgArt from '../assets/games/pubg.svg';
import bf6Art from '../assets/games/bf6.svg';
import rocketLeagueArt from '../assets/games/rocket-league.svg';
import fallGuysArt from '../assets/games/fall-guys.svg';
import mk1Art from '../assets/games/mk1.svg';
import sf6Art from '../assets/games/sf6.svg';
import tekken8Art from '../assets/games/tekken8.svg';
import brawlhallaArt from '../assets/games/brawlhalla.svg';
import valorantArt from '../assets/games/valorant.svg';
import lolArt from '../assets/games/lol.svg';
import codMobileArt from '../assets/games/cod-mobile.svg';
import warzoneMobileArt from '../assets/games/warzone-mobile.svg';
import pubgMobileArt from '../assets/games/pubg-mobile.svg';
import clashRoyaleArt from '../assets/games/clash-royale.svg';
import brawlStarsArt from '../assets/games/brawl-stars.svg';
import eightBallPoolArt from '../assets/games/8ball-pool.svg';
import { GAME_CATALOG } from './gameCatalog';

export const FEE_RATE = 0.1;
export const SIMILAR_SKILL_RANGE = 150;
export const WIDENED_SKILL_RANGE = 350;
export const ENTRY_AMOUNTS = [5, 10, 25, 50, 100] as const;
export const ACH_FEE_RATE = 0.005;
export const ACH_FEE_MAX = 5;
export const MIN_DEPOSIT = 10;
export const MIN_WITHDRAWAL = 0;
export const EXTRA_WITHDRAWAL_FEE = 1.5;
export const NEW_PLAYER_THRESHOLD = 5;

export const GAME_IDS: GameId[] = GAME_CATALOG.map((game) => game.id);

export interface GameMeta {
  id: GameId;
  name: string;
  shortName: string;
  genre: string;
  accent: string;
  art: string;
}

const GAME_ART: Record<string, string> = {
  mw4: mw4Art,
  bo7: bo7Art,
  bo6: bo6Art,
  warzone: warzoneArt,
  'cod-legacy': codLegacyArt,
  mlb26: mlb26Art,
  mlb25: mlb25Art,
  madden27: maddenArt,
  cfb27: cfb27Art,
  fc27: fcArt,
  nhl27: nhl27Art,
  nba2k27: nba2kArt,
  pga2k25: pga2k25Art,
  ufc6: ufc6Art,
  r6siege: r6SiegeArt,
  'halo-infinite': haloInfiniteArt,
  gears5: gears5Art,
  'rogue-company': rogueCompanyArt,
  'arc-raiders': arcRaidersArt,
  'marvel-rivals': marvelRivalsArt,
  overwatch2: overwatch2Art,
  fortnite: fortniteArt,
  apex: apexArt,
  pubg: pubgArt,
  bf6: bf6Art,
  'rocket-league': rocketLeagueArt,
  'fall-guys': fallGuysArt,
  mk1: mk1Art,
  sf6: sf6Art,
  tekken8: tekken8Art,
  brawlhalla: brawlhallaArt,
  valorant: valorantArt,
  lol: lolArt,
  'cod-mobile': codMobileArt,
  'warzone-mobile': warzoneMobileArt,
  'pubg-mobile': pubgMobileArt,
  'clash-royale': clashRoyaleArt,
  'brawl-stars': brawlStarsArt,
  '8ball-pool': eightBallPoolArt,
};

export const GAME_META: Record<GameId, GameMeta> = Object.fromEntries(
  GAME_CATALOG.map((game) => [
    game.id,
    {
      id: game.id,
      name: game.name,
      shortName: game.shortName,
      genre: game.genre,
      accent: game.accent,
      art: GAME_ART[game.id] ?? '',
    } satisfies GameMeta,
  ]),
);

export const PLATFORMS: PlatformId[] = [
  'Crossplay',
  'PC',
  'PlayStation 5',
  'Xbox Series X/S',
  'PlayStation 4',
  'PS/Xbox Controller',
  'PlayStation',
  'Xbox',
];

export const PLATFORM_META: Record<PlatformId, { label: string; color: string }> = {
  PC: { label: 'PC', color: '#00f0ff' },
  PlayStation: { label: 'PlayStation', color: '#6aa7ff' },
  'PlayStation 5': { label: 'PlayStation 5', color: '#6aa7ff' },
  'PlayStation 4': { label: 'PlayStation 4', color: '#7ea6ff' },
  Xbox: { label: 'Xbox', color: '#4ade80' },
  'Xbox Series X/S': { label: 'Xbox Series X/S', color: '#4ade80' },
  Crossplay: { label: 'Crossplay', color: '#b394ff' },
  'PS/Xbox Controller': { label: 'PS/Xbox Controller', color: '#f0abfc' },
};

/** Platform families used for matchmaking compatibility (PS5 ↔ PS4 ↔ PlayStation). */
const PLATFORM_FAMILIES: Record<PlatformId, string[]> = {
  PC: ['pc'],
  PlayStation: ['playstation'],
  'PlayStation 5': ['playstation'],
  'PlayStation 4': ['playstation'],
  Xbox: ['xbox'],
  'Xbox Series X/S': ['xbox'],
  'PS/Xbox Controller': ['playstation', 'xbox'],
  Crossplay: ['pc', 'playstation', 'xbox'],
};

export function platformsCompatible(a: PlatformId, b: PlatformId): boolean {
  if (a === b || a === 'Crossplay' || b === 'Crossplay') return true;
  const famA = PLATFORM_FAMILIES[a] ?? [String(a)];
  const famB = PLATFORM_FAMILIES[b] ?? [String(b)];
  return famA.some((family) => famB.includes(family));
}

export function gameSupportsPlatform(gamePlatforms: PlatformId[], platform: PlatformId): boolean {
  return gamePlatforms.some((item) => item === platform || platformsCompatible(item, platform));
}

export const MATCH_FORMATS: MatchFormat[] = ['1v1 Kill Race', '2v2 Kill Race', '1v1 Direct'];

export const FORMAT_META: Record<
  MatchFormat,
  { label: string; short: string; team: string; description: string; instruction: string }
> = {
  '1v1 Kill Race': {
    label: '1v1 Kill Race',
    short: '1v1 Kill Race',
    team: 'Solo',
    description: 'Solo drop with No fill. Highest eliminations in the match wins.',
    instruction:
      'Add your opponent, party up in the same lobby (No fill), then play one match. The player with the most eliminations when the match ends wins.',
  },
  '2v2 Kill Race': {
    label: '2v2 Kill Race',
    short: '2v2 Kill Race',
    team: 'Duos',
    description: 'Both duos party up in Quads (No fill). Combined team eliminations decide the win.',
    instruction:
      'Both duos party up in the same Quads (No fill) lobby and play one match. Either teammate can submit or confirm the team score. Higher combined team eliminations wins and moves on immediately.',
  },
  '1v1 Direct': {
    label: '1v1 Direct',
    short: '1v1 Direct',
    team: 'Head-to-head',
    description: 'Private lobby or in-game match. Highest score wins.',
    instruction:
      'Invite your opponent to a private lobby using the match rules. Play the full match and take a clear screenshot or clip of the final score.',
  },
};

export const TIEBREAKERS = [
  'Highest Damage',
  'Rematch',
  'Total Score',
  'Replay Review',
  'Best K/D',
  'Sudden Death',
] as const;

export const TIER_ORDER: TierName[] = ['Bronze', 'Silver', 'Gold', 'Diamond'];

export const TIER_META: Record<
  TierName,
  { min: number; max: number; color: string; bg: string; border: string }
> = {
  Bronze: {
    min: 0,
    max: 1199,
    color: '#e3a16c',
    bg: 'rgba(227, 161, 108, 0.12)',
    border: 'rgba(227, 161, 108, 0.35)',
  },
  Silver: {
    min: 1200,
    max: 1399,
    color: '#d4def0',
    bg: 'rgba(203, 213, 225, 0.12)',
    border: 'rgba(203, 213, 225, 0.35)',
  },
  Gold: {
    min: 1400,
    max: 1699,
    color: '#ffd24a',
    bg: 'rgba(255, 210, 74, 0.12)',
    border: 'rgba(255, 210, 74, 0.38)',
  },
  Diamond: {
    min: 1700,
    max: 99999,
    color: '#7df9ff',
    bg: 'rgba(0, 240, 255, 0.12)',
    border: 'rgba(0, 240, 255, 0.42)',
  },
};

export function getTier(sr: number): TierName {
  if (sr >= TIER_META.Diamond.min) return 'Diamond';
  if (sr >= TIER_META.Gold.min) return 'Gold';
  if (sr >= TIER_META.Silver.min) return 'Silver';
  return 'Bronze';
}

export function tierIndex(tier: TierName): number {
  return TIER_ORDER.indexOf(tier);
}

export function divisionMaxTier(division: TournamentDivision): number {
  if (division === 'Silver & Under') return tierIndex('Silver');
  if (division === 'Gold & Under') return tierIndex('Gold');
  return tierIndex('Diamond');
}

export function isEligibleForDivision(sr: number, division: TournamentDivision): boolean {
  return tierIndex(getTier(sr)) <= divisionMaxTier(division);
}

export const ACCOUNT_META: Record<
  AccountKey,
  { label: string; game: string; color: string; placeholder: string }
> = {
  activision: {
    label: 'Activision ID',
    game: 'Call of Duty · Warzone',
    color: '#ffb020',
    placeholder: 'YourName#1234567',
  },
  epic: {
    label: 'Epic Display Name',
    game: 'Fortnite · Rocket League · Fall Guys',
    color: '#a78bfa',
    placeholder: 'EpicDisplayName',
  },
  ea: {
    label: 'EA ID',
    game: 'Battlefield 6: Redsec',
    color: '#ff7a59',
    placeholder: 'EA_ID',
  },
  psn: {
    label: 'PlayStation Network',
    game: 'PSN Gamertag',
    color: '#6aa7ff',
    placeholder: 'PSN_ID',
  },
  xbox: {
    label: 'Xbox Gamertag',
    game: 'Halo Infinite · Gears 5',
    color: '#4ade80',
    placeholder: 'Gamertag',
  },
  '2k': {
    label: '2K Account / PSN / Xbox Gamertag',
    game: 'Legacy 2K ID',
    color: '#ff5ea8',
    placeholder: '2K ID, PSN or Gamertag',
  },
  mlb: {
    label: 'PSN / Xbox Gamertag / MLB The Show ID',
    game: 'Legacy MLB The Show ID',
    color: '#38bdf8',
    placeholder: 'PSN, Gamertag or MLB ID',
  },
  sports: {
    label: 'PSN / Xbox Gamertag / EA ID / 2K ID',
    game: 'MLB The Show · Madden · College Football · EA SPORTS FC · NHL · NBA 2K · PGA Tour 2K · UFC',
    color: '#22d3ee',
    placeholder: 'PSN, Xbox Gamertag, EA ID or 2K ID',
  },
  ubisoft: {
    label: 'Ubisoft Connect ID',
    game: 'Rainbow Six Siege',
    color: '#4da3ff',
    placeholder: 'UbisoftConnectID',
  },
  ingame: {
    label: 'In-Game Display Name',
    game: 'Rogue Company',
    color: '#fbbf24',
    placeholder: 'InGameName',
  },
  embark: {
    label: 'Embark ID',
    game: 'ARC Raiders',
    color: '#fb923c',
    placeholder: 'EmbarkID#1234',
  },
  marvel: {
    label: 'In-Game UID / Username',
    game: 'Marvel Rivals',
    color: '#ff4d6d',
    placeholder: 'UID or Username',
  },
  battletag: {
    label: 'BattleTag',
    game: 'Overwatch 2',
    color: '#f59e0b',
    placeholder: 'BattleTag#1234',
  },
  apex: {
    label: 'EA / In-Game Display Name',
    game: 'Apex Legends',
    color: '#eab308',
    placeholder: 'EA ID or In-Game Name',
  },
  pubg: {
    label: 'PUBG In-Game Nickname',
    game: 'PUBG: BATTLEGROUNDS',
    color: '#facc15',
    placeholder: 'PUBG_Nickname',
  },
  wbgames: {
    label: 'WB Games / Platform ID',
    game: 'Mortal Kombat 1',
    color: '#f97316',
    placeholder: 'WB Games or Platform ID',
  },
  capcom: {
    label: 'Capcom ID / Fighter Name',
    game: 'Street Fighter 6',
    color: '#fde047',
    placeholder: 'Capcom ID or Fighter Name',
  },
  tekken: {
    label: 'Tekken ID',
    game: 'Tekken 8',
    color: '#c084fc',
    placeholder: 'TekkenID',
  },
  brawlhalla: {
    label: 'In-Game Username',
    game: 'Brawlhalla',
    color: '#7df9ff',
    placeholder: 'InGameUsername',
  },
  riot: {
    label: 'Riot ID + Tagline',
    game: 'VALORANT · League of Legends',
    color: '#ff4655',
    placeholder: 'RiotID#TAG',
  },
  codmobile: {
    label: 'UID / In-Game Name',
    game: 'Call of Duty: Mobile',
    color: '#00e5ff',
    placeholder: 'UID or In-Game Name',
  },
  pubgmobile: {
    label: 'Character ID',
    game: 'PUBG Mobile',
    color: '#fb923c',
    placeholder: 'CharacterID',
  },
  playertag: {
    label: 'Player Tag #',
    game: 'Clash Royale · Brawl Stars',
    color: '#3b82f6',
    placeholder: '#PlayerTag',
  },
  pool: {
    label: 'Unique ID',
    game: '8 Ball Pool',
    color: '#16a34a',
    placeholder: 'UniquePlayerID',
  },
};

// State cash-play eligibility now comes from the Owner-editable 50-state + D.C. permission grid
// (defaults live in src/lib/stateCompliance.ts: 14 Free-only states, 36 states + D.C. open).

export const US_STATES = [
  'Alabama',
  'Alaska',
  'Arizona',
  'Arkansas',
  'California',
  'Colorado',
  'Connecticut',
  'Delaware',
  'District of Columbia',
  'Florida',
  'Georgia',
  'Hawaii',
  'Idaho',
  'Illinois',
  'Indiana',
  'Iowa',
  'Kansas',
  'Kentucky',
  'Louisiana',
  'Maine',
  'Maryland',
  'Massachusetts',
  'Michigan',
  'Minnesota',
  'Mississippi',
  'Missouri',
  'Montana',
  'Nebraska',
  'Nevada',
  'New Hampshire',
  'New Jersey',
  'New Mexico',
  'New York',
  'North Carolina',
  'North Dakota',
  'Ohio',
  'Oklahoma',
  'Oregon',
  'Pennsylvania',
  'Rhode Island',
  'South Carolina',
  'South Dakota',
  'Tennessee',
  'Texas',
  'Utah',
  'Vermont',
  'Virginia',
  'Washington',
  'West Virginia',
  'Wisconsin',
  'Wyoming',
];

export const STATE_CODES: Record<string, string> = {
  Alabama: 'AL',
  Alaska: 'AK',
  Arizona: 'AZ',
  Arkansas: 'AR',
  California: 'CA',
  Colorado: 'CO',
  Connecticut: 'CT',
  Delaware: 'DE',
  'District of Columbia': 'DC',
  Florida: 'FL',
  Georgia: 'GA',
  Hawaii: 'HI',
  Idaho: 'ID',
  Illinois: 'IL',
  Indiana: 'IN',
  Iowa: 'IA',
  Kansas: 'KS',
  Kentucky: 'KY',
  Louisiana: 'LA',
  Maine: 'ME',
  Maryland: 'MD',
  Massachusetts: 'MA',
  Michigan: 'MI',
  Minnesota: 'MN',
  Mississippi: 'MS',
  Missouri: 'MO',
  Montana: 'MT',
  Nebraska: 'NE',
  Nevada: 'NV',
  'New Hampshire': 'NH',
  'New Jersey': 'NJ',
  'New Mexico': 'NM',
  'New York': 'NY',
  'North Carolina': 'NC',
  'North Dakota': 'ND',
  Ohio: 'OH',
  Oklahoma: 'OK',
  Oregon: 'OR',
  Pennsylvania: 'PA',
  'Rhode Island': 'RI',
  'South Carolina': 'SC',
  'South Dakota': 'SD',
  Tennessee: 'TN',
  Texas: 'TX',
  Utah: 'UT',
  Vermont: 'VT',
  Virginia: 'VA',
  Washington: 'WA',
  'West Virginia': 'WV',
  Wisconsin: 'WI',
  Wyoming: 'WY',
};

const QUEUE_BASE: Record<GameId, number> = Object.fromEntries(
  GAME_CATALOG.map((game) => [game.id, game.queueBase]),
);

const FORMAT_MULT: Record<MatchFormat, number> = {
  '1v1 Kill Race': 1,
  '2v2 Kill Race': 0.56,
  '1v1 Direct': 0.78,
};

const MODE_MULT: Record<MatchmakingMode, number> = {
  balanced: 0.94,
  any: 1.08,
};

export function queueCount(
  game: GameId,
  format: MatchFormat,
  mode: MatchmakingMode,
  base?: number,
): number {
  const gameBase = base ?? QUEUE_BASE[game] ?? 300;
  const formatMult = FORMAT_MULT[format] ?? (/direct/i.test(format) ? 0.78 : 0.56);
  return Math.round(gameBase * formatMult * (MODE_MULT[mode] ?? 1));
}

export const TOTAL_IN_QUEUE = Object.values(QUEUE_BASE).reduce((sum, n) => sum + n, 0);
