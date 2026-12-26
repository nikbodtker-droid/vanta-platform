import type { AccountKey, FormatScoreType, GameRiskTier, PlatformId, Tiebreaker } from '../types';

/**
 * Owner Game & H2H Format Builder — Master Game Catalog.
 * Single source of truth for the 39 titles across 7 categories, their
 * format cards, rule pills, required gamertag tags and Moderate-Risk (Tier 2)
 * publisher disclaimer. Mirrored into supabase/migrations so the backend
 * matches the demo seed.
 */

export type CatalogCategoryId = 'cod' | 'sports' | 'tactical' | 'br' | 'fighting' | 'moba' | 'mobile';

export interface CatalogCategory {
  id: CatalogCategoryId;
  /** Category heading from the Master Game Catalog. */
  name: string;
  /** Required gamertag tag label for the category, when the category shares one. */
  requiredTag: string;
}

export const CATALOG_CATEGORIES: CatalogCategory[] = [
  { id: 'cod', name: 'Call of Duty Franchise', requiredTag: 'Activision ID' },
  { id: 'sports', name: 'Sports & Combat Titles', requiredTag: 'PSN / Xbox Gamertag / EA ID / 2K ID' },
  { id: 'tactical', name: 'Tactical, Arena & Extraction Shooters', requiredTag: 'Title-specific ID' },
  { id: 'br', name: 'Battle Royales & Car Soccer', requiredTag: 'Title-specific ID' },
  { id: 'fighting', name: 'Fighting Games', requiredTag: 'Title-specific ID' },
  { id: 'moba', name: 'PC Competitive MOBAs & Tactical', requiredTag: 'Riot ID + Tagline' },
  { id: 'mobile', name: 'Mobile & Cross-Platform Casual Titles', requiredTag: 'Title-specific ID' },
];

export const CATEGORY_LABELS: Record<CatalogCategoryId, string> = Object.fromEntries(
  CATALOG_CATEGORIES.map((category) => [category.id, category.name]),
) as Record<CatalogCategoryId, string>;

/** Standard non-affiliation disclaimer required on every Moderate-Risk (Tier 2) game. */
export const NON_AFFILIATION_DISCLAIMER =
  'Vanta Skill Arena is an independent platform and is not affiliated with or endorsed by the game publisher.';

export const MODERATE_RISK_LABEL = 'Moderate-Risk (Tier 2)';

export interface CatalogFormat {
  name: string;
  /** Short pill badge shown on the format radio card (max 24 chars). */
  badge: string;
  /** Rule pills shown under the format card title and on cards / in the match room (max 8 pills, 40 chars each). */
  rulePills: string[];
  scoreType: FormatScoreType;
  teamSize: number;
  /** All team sizes the format supports (1–6 players per side); defaults to [teamSize]. */
  teamSizes?: number[];
  supportsRestrictedTeams?: boolean;
  description: string;
  matchTimerMins: number;
  defaultTiebreaker: Tiebreaker;
  tiebreakers: Tiebreaker[];
}

export interface CatalogGame {
  id: string;
  name: string;
  shortName: string;
  slug: string;
  genre: string;
  icon: string;
  accent: string;
  platforms: PlatformId[];
  gamertagType: AccountKey;
  twitchCategoryId: string;
  queueBase: number;
  category: CatalogCategoryId;
  riskTier: GameRiskTier;
  restrictedTeams: string[];
  restrictedTeamsEnabled: boolean;
  formats: CatalogFormat[];
}

export const RESTRICTED_TEAMS_LABEL = 'Restricted Teams';

/** Search & Destroy cards: the match winner takes it, so overtime and Win-by-Two count. */
export const COD_SD_TEAM_SIZES = [1, 2, 3, 4, 5, 6];
export const COD_SD_WIN_PILL = 'Team to Win Match';
export const COD_SD_DESCRIPTION =
  'Private Match Search & Destroy. Standard First to 6 Rounds (accounts for overtime/Win by Two). Whichever player or team wins the match takes the victory.';

const NBA_RESTRICTED_TEAMS = ['Oklahoma City Thunder', 'San Antonio Spurs'];
const KILL_RACE_TIEBREAKERS: Tiebreaker[] = ['Highest Damage', 'Rematch', 'Total Score', 'Best K/D'];
const SPORT_TIEBREAKERS: Tiebreaker[] = ['Total Score', 'Rematch', 'Replay Review', 'Sudden Death'];
const FIGHT_TIEBREAKERS: Tiebreaker[] = ['Rematch', 'Total Score', 'Replay Review'];

/** Kill-based format card (kill race, kill limit, TDM, extraction race). */
function killer(
  name: string,
  badge: string,
  rulePills: string[],
  description: string,
  extra: Partial<CatalogFormat> = {},
): CatalogFormat {
  return {
    name,
    badge,
    rulePills,
    scoreType: 'kill-race',
    teamSize: 1,
    description,
    matchTimerMins: 120,
    defaultTiebreaker: 'Highest Damage',
    tiebreakers: KILL_RACE_TIEBREAKERS,
    ...extra,
  };
}

/** Direct match format card (rounds, innings, sets, goals, circuits, placement). */
function match(
  name: string,
  badge: string,
  rulePills: string[],
  description: string,
  extra: Partial<CatalogFormat> = {},
): CatalogFormat {
  return {
    name,
    badge,
    rulePills,
    scoreType: 'direct',
    teamSize: 1,
    description,
    matchTimerMins: 60,
    defaultTiebreaker: 'Total Score',
    tiebreakers: SPORT_TIEBREAKERS,
    ...extra,
  };
}

/** Fighting-game format card (sets / first-to series). */
function fight(
  name: string,
  badge: string,
  rulePills: string[],
  description: string,
  extra: Partial<CatalogFormat> = {},
): CatalogFormat {
  return match(name, badge, rulePills, description, {
    defaultTiebreaker: 'Rematch',
    tiebreakers: FIGHT_TIEBREAKERS,
    ...extra,
  });
}

function mlbCard(group: 'Regular Teams' | 'Diamond Dynasty', innings: 3 | 6 | 9): CatalogFormat {
  const badgeGroup = group === 'Diamond Dynasty' ? 'DIAMOND' : 'REGULAR';
  return match(
    `${group} (${innings} Innings)`,
    `${badgeGroup} · ${innings} INNINGS`,
    [
      `${innings} Innings`,
      group,
      'Challenge Friend Online',
      'Hall of Fame or Legend Difficulty',
      'Guess Pitch OFF',
      'Quick Counts OFF',
      'Balks OFF',
    ],
    `${group} · ${innings} Innings. Challenge Friend Online on Hall of Fame or Legend difficulty. Guess Pitch OFF, Quick Counts OFF, Balks OFF.`,
    { matchTimerMins: 45 },
  );
}

const MLB_PLATFORMS: PlatformId[] = ['PS/Xbox Controller', 'PlayStation 5', 'Xbox Series X/S', 'Crossplay'];
const CONSOLE_PLATFORMS: PlatformId[] = ['PlayStation 5', 'Xbox Series X/S', 'PC', 'Crossplay'];
const PC_CONSOLE_CROSSPLAY: PlatformId[] = ['PC', 'PlayStation 5', 'Xbox Series X/S', 'Crossplay'];
const XBOX_CROSSPLAY: PlatformId[] = ['Xbox Series X/S', 'Xbox', 'PC', 'Crossplay'];

const FORTNITE_PILLS = [
  'Public Lobbies Only',
  'Custom Matchmaking Keys Prohibited',
  'Minimum 250 Account Matches',
  'No Mobile/Switch',
  'Twitch Stream Required',
];

export const GAME_CATALOG: CatalogGame[] = [
  /* ------------------------------------------------------------------ */
  /* Category 1: Call of Duty Franchise (Activision ID)                  */
  /* ------------------------------------------------------------------ */
  {
    id: 'mw4',
    name: 'Call of Duty: Modern Warfare 4',
    shortName: 'Modern Warfare 4',
    slug: 'cod-modern-warfare-4',
    genre: 'Call of Duty',
    icon: '🎖️',
    accent: '#84cc16',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'activision',
    twitchCategoryId: '1023124805',
    queueBase: 397,
    category: 'cod',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Search & Destroy',
        '1V1 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '2v2 Search & Destroy',
        '2V2 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSize: 2, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '1v1 Gunfight',
        'GUNFIGHT',
        ['Private Match', 'First to 6 Rounds (S&D/Gunfight)', 'Twitch Stream Required'],
        'Private Match Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Gunfight',
        '2V2 GUNFIGHT',
        ['Private Match', 'First to 6 Rounds (S&D/Gunfight)', 'Twitch Stream Required'],
        'Private Match 2v2 Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
      match(
        '1v1 Hardpoint',
        'HARDPOINT',
        ['Private Match', '250 Points (Hardpoint)', 'Twitch Stream Required'],
        'Private Match Hardpoint. First to 250 points takes the match.',
        { matchTimerMins: 45 },
      ),
    ],
  },
  {
    id: 'bo7',
    name: 'Call of Duty: Black Ops 7',
    shortName: 'Black Ops 7',
    slug: 'cod-black-ops-7',
    genre: 'Call of Duty',
    icon: '🔫',
    accent: '#38bdf8',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'activision',
    twitchCategoryId: '1023124807',
    queueBase: 421,
    category: 'cod',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Search & Destroy',
        '1V1 S&D',
        ['Private Match (MP)', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '2v2 Search & Destroy',
        '2V2 S&D',
        ['Private Match (MP)', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSize: 2, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '1v1 Gunfight',
        'GUNFIGHT',
        ['Private Match (MP)', 'First to 6 Rounds (MP)', 'Twitch Stream Required'],
        'Private Match Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Gunfight',
        '2V2 GUNFIGHT',
        ['Private Match (MP)', 'First to 6 Rounds (MP)', 'Twitch Stream Required'],
        'Private Match 2v2 Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
      killer(
        '1v1 Zombies High-Round / Kills Race',
        'ZOMBIES · 1V1',
        ['Co-op Private Lobby (Zombies)', 'Twitch Stream Required'],
        'Co-op Private Lobby Zombies. Highest round or most kills wins the race.',
      ),
      killer(
        '2v2 Zombies High-Round / Kills Race',
        'ZOMBIES · 2V2',
        ['Co-op Private Lobby (Zombies)', 'Twitch Stream Required'],
        'Co-op Private Lobby Zombies for two duos. Highest round or most kills wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'bo6',
    name: 'Call of Duty: Black Ops 6',
    shortName: 'Black Ops 6',
    slug: 'cod-black-ops-6',
    genre: 'Call of Duty',
    icon: '🎯',
    accent: '#f97316',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'activision',
    twitchCategoryId: '',
    queueBase: 448,
    category: 'cod',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Search & Destroy',
        '1V1 S&D',
        ['Private Match (S&D/Gunfight)', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '2v2 Search & Destroy',
        '2V2 S&D',
        ['Private Match (S&D/Gunfight)', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSize: 2, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '1v1 Gunfight',
        'GUNFIGHT',
        ['Private Match (S&D/Gunfight)', 'Twitch Stream Required'],
        'Private Match Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Gunfight',
        '2V2 GUNFIGHT',
        ['Private Match (S&D/Gunfight)', 'Twitch Stream Required'],
        'Private Match 2v2 Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
      match(
        '2–8 Player Gun Game (FFA)',
        'GUN GAME · FFA',
        [
          'Party Public Queue (Gun Game)',
          'Higher Final Leaderboard Placement Wins',
          'Twitch Stream Required',
        ],
        '2–8 player Gun Game (1v1v1 up to 8-player FFA) in a Party Public Queue. Higher final leaderboard placement wins.',
      ),
    ],
  },
  {
    id: 'warzone',
    name: 'Call of Duty: Warzone',
    shortName: 'Warzone',
    slug: 'warzone',
    genre: 'Battle Royale',
    icon: '🪖',
    accent: '#ffb020',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'activision',
    twitchCategoryId: '509658',
    queueBase: 562,
    category: 'cod',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '1v1 Kill Race (Uncapped)',
        'KILL RACE · 1V1',
        ['Public Lobby Only', 'Uncapped Kills', 'Twitch Stream Required'],
        'Warzone (including Hajin Conflict & Resurgence) public lobby. Uncapped kills; most kills wins.',
      ),
      killer(
        '2v2 Same-Squad Kill Race (Uncapped)',
        'KILL RACE · 2V2',
        [
          'Public Lobby Only',
          '2v2 Teams Queue Together in Quads',
          'Uncapped Kills',
          'Twitch Stream Required',
        ],
        'Warzone public lobby, two duos in the same squad. Uncapped combined team kills wins.',
        { teamSize: 2 },
      ),
      killer(
        '2v2 Kill + Placement Points Race',
        'KILL + PLACEMENT',
        [
          'Public Lobby Only',
          '2v2 Teams Queue Together in Quads',
          'Kill + Placement Points',
          'Twitch Stream Required',
        ],
        'Warzone public lobby, two duos in the same squad. Combined kills plus placement points wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'cod-legacy',
    name: 'Call of Duty: Legacy Titles',
    shortName: 'CoD Legacy',
    slug: 'cod-legacy-titles',
    genre: 'Call of Duty',
    icon: '📼',
    accent: '#a3e635',
    platforms: ['PC', 'PlayStation 5', 'Xbox Series X/S', 'Crossplay'],
    gamertagType: 'activision',
    twitchCategoryId: '',
    queueBase: 310,
    category: 'cod',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Search & Destroy',
        '1V1 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '2v2 Search & Destroy',
        '2V2 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSize: 2, teamSizes: COD_SD_TEAM_SIZES },
      ),
      killer(
        '1v1 Radar Always On (15–30 Kills)',
        'RADAR · 1V1',
        ['Private Match', 'Radar Always On', '15–30 Kill Limit', 'Twitch Stream Required'],
        'Private Match with Radar Always On. Kill limit set between 15 and 30 kills.',
        { matchTimerMins: 45 },
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 2: Sports & Combat Titles                                  */
  /* ------------------------------------------------------------------ */
  {
    id: 'mlb26',
    name: 'MLB The Show 26',
    shortName: 'MLB The Show 26',
    slug: 'mlb-the-show-26',
    genre: 'Sports',
    icon: '⚾',
    accent: '#38bdf8',
    platforms: MLB_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '1023124808',
    queueBase: 263,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      mlbCard('Regular Teams', 3),
      mlbCard('Regular Teams', 6),
      mlbCard('Regular Teams', 9),
      mlbCard('Diamond Dynasty', 3),
      mlbCard('Diamond Dynasty', 6),
      mlbCard('Diamond Dynasty', 9),
    ],
  },
  {
    id: 'mlb25',
    name: 'MLB The Show 25',
    shortName: 'MLB The Show 25',
    slug: 'mlb-the-show-25',
    genre: 'Sports',
    icon: '⚾',
    accent: '#60a5fa',
    platforms: MLB_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '1023124809',
    queueBase: 229,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      mlbCard('Regular Teams', 3),
      mlbCard('Regular Teams', 6),
      mlbCard('Regular Teams', 9),
      mlbCard('Diamond Dynasty', 3),
      mlbCard('Diamond Dynasty', 6),
      mlbCard('Diamond Dynasty', 9),
    ],
  },
  {
    id: 'madden27',
    name: 'Madden NFL 27',
    shortName: 'Madden 27',
    slug: 'madden-nfl-27',
    genre: 'Sports',
    icon: '🏈',
    accent: '#22d3ee',
    platforms: CONSOLE_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '50831709',
    queueBase: 274,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        'Regular Teams · 1v1 H2H',
        '1V1 H2H',
        [
          'Regular Teams',
          '1v1 Head-to-Head',
          'Online Friend Match',
          '5- or 6-Min Quarters',
          'All-Madden Difficulty',
        ],
        'Regular NFL teams. Online Friend Match, 5- or 6-minute quarters, All-Madden difficulty.',
      ),
      match(
        'Regular Teams · 2v2 KO / Squads',
        '2V2 KO / SQUADS',
        [
          'Regular Teams',
          '2v2 Superstar KO / Squads',
          'Online Friend Match',
          '5- or 6-Min Quarters',
          'All-Madden Difficulty',
        ],
        'Regular NFL teams. 2v2 Superstar KO / Squads, 5- or 6-minute quarters, All-Madden difficulty.',
        { teamSize: 2 },
      ),
      match(
        'Ultimate Team (MUT) · 1v1 H2H',
        'MUT · 1V1 H2H',
        [
          'Ultimate Team (MUT)',
          '1v1 Head-to-Head',
          'Online Friend Match',
          '5- or 6-Min Quarters',
          'All-Madden Difficulty',
        ],
        'Madden Ultimate Team. 1v1 Head-to-Head Online Friend Match, 5- or 6-minute quarters, All-Madden difficulty.',
      ),
      match(
        'Ultimate Team (MUT) · 2v2 Squads',
        'MUT · 2V2 SQUADS',
        [
          'Ultimate Team (MUT)',
          '2v2 Superstar KO / Squads',
          'Online Friend Match',
          '5- or 6-Min Quarters',
          'All-Madden Difficulty',
        ],
        'Madden Ultimate Team. 2v2 Superstar KO / Squads, 5- or 6-minute quarters, All-Madden difficulty.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'cfb27',
    name: 'EA Sports College Football 27',
    shortName: 'College Football 27',
    slug: 'ea-sports-college-football-27',
    genre: 'Sports',
    icon: '🏟️',
    accent: '#f59e0b',
    platforms: CONSOLE_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '50831710',
    queueBase: 238,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        'Regular Teams · 1v1 H2H',
        '1V1 H2H',
        [
          'Regular Teams',
          '1v1 Head-to-Head',
          'Play a Friend Online',
          'College Teams',
          '4- or 5-Min Quarters',
          'Heisman Difficulty',
        ],
        'College teams. Play a Friend Online, 4- or 5-minute quarters, Heisman difficulty.',
      ),
      match(
        'College Ultimate Team (CUT) · 1v1',
        'CUT · 1V1 H2H',
        [
          'College Ultimate Team (CUT)',
          '1v1 Head-to-Head',
          'Play a Friend Online',
          'College Teams',
          '4- or 5-Min Quarters',
          'Heisman Difficulty',
        ],
        'College Ultimate Team (CUT). Play a Friend Online, 4- or 5-minute quarters, Heisman difficulty.',
      ),
    ],
  },
  {
    id: 'fc27',
    name: 'EA SPORTS FC 27',
    shortName: 'EA FC 27',
    slug: 'ea-fc-27',
    genre: 'Sports',
    icon: '⚽',
    accent: '#b8ff3d',
    platforms: ['PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PC', 'Crossplay'],
    gamertagType: 'sports',
    twitchCategoryId: '1745202732',
    queueBase: 389,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        'Regular Clubs · 1v1 Friendlies',
        'FRIENDLIES · 1V1',
        ['Regular Clubs', '1v1 Online Friendlies', '6-Min Halves', 'Tactical Defending'],
        'Regular Clubs in a 1v1 Online Friendly. 6-minute halves, Tactical Defending.',
      ),
      match(
        'Ultimate Team · 1v1 Ultimate Team',
        'ULTIMATE TEAM',
        ['Ultimate Team', '1v1 Ultimate Team', '6-Min Halves', 'Tactical Defending'],
        'EA SPORTS FC Ultimate Team. 6-minute halves, Tactical Defending.',
      ),
      match(
        'Rush Clubs · 2v2 Rush Clubs',
        'RUSH CLUBS · 2V2',
        ['Rush Clubs', '2v2 Rush Clubs', '6-Min Halves', 'Tactical Defending'],
        'Rush Clubs 2v2 match. 6-minute halves, Tactical Defending.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'nhl27',
    name: 'NHL 27',
    shortName: 'NHL 27',
    slug: 'nhl-27',
    genre: 'Sports',
    icon: '🏒',
    accent: '#93c5fd',
    platforms: ['PlayStation 5', 'Xbox Series X/S', 'Crossplay'],
    gamertagType: 'sports',
    twitchCategoryId: '',
    queueBase: 214,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        'Online Versus · 1v1 Friend Match',
        'ONLINE VERSUS',
        ['Online Versus', '1v1 Online Versus Friend Match', '4-Min Periods', 'Superstar Difficulty'],
        'Online Versus Friend Match. 4-minute periods on Superstar difficulty.',
      ),
      match(
        'Hockey Ultimate Team (HUT) · 1v1',
        'HUT · 1V1',
        [
          'Hockey Ultimate Team (HUT)',
          '1v1 Online Versus Friend Match',
          '4-Min Periods',
          'Superstar Difficulty',
        ],
        'Hockey Ultimate Team (HUT) friend match. 4-minute periods on Superstar difficulty.',
      ),
    ],
  },
  {
    id: 'nba2k27',
    name: 'NBA 2K27',
    shortName: 'NBA 2K27',
    slug: 'nba-2k27',
    genre: 'Sports',
    icon: '🏀',
    accent: '#ff5ea8',
    platforms: CONSOLE_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '513113',
    queueBase: 318,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: NBA_RESTRICTED_TEAMS,
    restrictedTeamsEnabled: true,
    formats: [
      match(
        'Play Now (Regular Teams) · 1v1',
        'PLAY NOW · 1V1',
        ['Play Now (Regular Teams)', '1v1 Play Now Online', '5-Min Quarters', 'Hall of Fame Difficulty'],
        'Play Now Online with regular NBA teams. 5-minute quarters on Hall of Fame difficulty.',
        { supportsRestrictedTeams: true },
      ),
      match(
        'MyTeam · 1v1 MyTeam',
        'MYTEAM · 1V1',
        ['MyTeam', '1v1 MyTeam', '5-Min Quarters', 'Hall of Fame Difficulty'],
        'NBA 2K MyTeam. 5-minute quarters on Hall of Fame difficulty.',
      ),
      match(
        'MyPark Court · 1v1',
        'MYPARK · 1V1',
        ['MyPark / MyCourt', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],
        'MyPark / MyCourt 1v1 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',
      ),
      match(
        'MyPark Court · 2v2',
        'MYPARK · 2V2',
        ['MyPark / MyCourt', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],
        'MyPark / MyCourt 2v2 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'pga2k25',
    name: 'PGA Tour 2K25',
    shortName: 'PGA Tour 2K25',
    slug: 'pga-tour-2k25',
    genre: 'Sports',
    icon: '⛳',
    accent: '#4ade80',
    platforms: CONSOLE_PLATFORMS,
    gamertagType: 'sports',
    twitchCategoryId: '',
    queueBase: 156,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Stroke Play',
        'STROKE PLAY',
        ['Private Match', '9 or 18 Holes', 'Pro or Master Swing Difficulty'],
        'Private Match Stroke Play. 9 or 18 holes on Pro or Master swing difficulty.',
      ),
      match(
        '1v1 Match Play',
        'MATCH PLAY',
        ['Private Match', '9 or 18 Holes', 'Pro or Master Swing Difficulty'],
        'Private Match Match Play. 9 or 18 holes on Pro or Master swing difficulty.',
      ),
      match(
        '2v2 Alternate Shot',
        'ALTERNATE SHOT',
        ['Private Match', '9 or 18 Holes', 'Pro or Master Swing Difficulty'],
        'Private Match 2v2 Alternate Shot. 9 or 18 holes on Pro or Master swing difficulty.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'ufc6',
    name: 'UFC 6',
    shortName: 'UFC 6',
    slug: 'ufc-6',
    genre: 'Combat Sports',
    icon: '🥊',
    accent: '#e11d48',
    platforms: ['PlayStation 5', 'Xbox Series X/S', 'Crossplay'],
    gamertagType: 'sports',
    twitchCategoryId: '',
    queueBase: 192,
    category: 'sports',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      fight(
        '1v1 Stand & Bang',
        'STAND & BANG',
        ['Invite Player', '3 or 5 Rounds', 'Equalized or Competitive Fighter Ratings'],
        'Invite Player Stand & Bang. 3 or 5 rounds with Equalized/Competitive Fighter Ratings.',
      ),
      fight(
        '1v1 MMA Championship Rules',
        'CHAMPIONSHIP',
        ['Invite Player', '3 or 5 Rounds', 'Equalized or Competitive Fighter Ratings'],
        'Invite Player MMA Championship Rules. 3 or 5 rounds with Equalized/Competitive Fighter Ratings.',
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 3: Tactical, Arena & Extraction Shooters                   */
  /* ------------------------------------------------------------------ */
  {
    id: 'r6siege',
    name: 'Rainbow Six Siege',
    shortName: 'R6 Siege',
    slug: 'rainbow-six-siege',
    genre: 'Tactical Shooter',
    icon: '🛡️',
    accent: '#4da3ff',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'ubisoft',
    twitchCategoryId: '',
    queueBase: 348,
    category: 'tactical',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 One-Site Bomb',
        'ONE-SITE · 1V1',
        [
          'Custom Online Game',
          'Pro League HUD',
          'Standard HP (100)',
          'Oregon / Clubhouse / Villa',
          'Twitch Stream Required',
        ],
        'Custom Online Game One-Site Bomb on Oregon, Clubhouse or Villa. Pro League HUD, Standard HP (100).',
      ),
      match(
        '2v2 Custom Bomb',
        'CUSTOM BOMB · 2V2',
        ['Custom Online Game', 'Pro League HUD', 'Standard HP (100)', 'Twitch Stream Required'],
        'Custom Online Game 2v2 Bomb. Pro League HUD, Standard HP (100).',
        { teamSize: 2 },
      ),
      match(
        '5v5 Competitive Custom',
        '5V5 CUSTOM',
        ['Custom Online Game', 'Pro League HUD', 'Standard HP (100)', 'Twitch Stream Required'],
        'Custom Online Game 5v5 Competitive. Pro League HUD, Standard HP (100).',
      ),
    ],
  },
  {
    id: 'halo-infinite',
    name: 'Halo Infinite',
    shortName: 'Halo Infinite',
    slug: 'halo-infinite',
    genre: 'Arena Shooter',
    icon: '🛸',
    accent: '#22c55e',
    platforms: XBOX_CROSSPLAY,
    gamertagType: 'xbox',
    twitchCategoryId: '',
    queueBase: 302,
    category: 'tactical',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Slayer (BR/Bandit Starts)',
        'SLAYER · 1V1',
        ['Custom Game', 'BR/Bandit Starts', 'First to 15 or 25 Kills (1v1)', 'Twitch Stream Required'],
        'Custom Game Slayer with BR or Bandit starts. First to 15 or 25 kills wins.',
      ),
      match(
        '2v2 Slayer',
        'SLAYER · 2V2',
        ['Custom Game', 'First to 15 or 25 Kills', 'Twitch Stream Required'],
        'Custom Game 2v2 Slayer. First to 15 or 25 team kills wins.',
        { teamSize: 2 },
      ),
      match(
        '2v2 Oddball / King of the Hill',
        'OBJ · 2V2',
        ['Custom Game', 'Oddball / King of the Hill', 'Twitch Stream Required'],
        'Custom Game 2v2 Oddball or King of the Hill. Highest objective score wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'gears5',
    name: 'Gears 5',
    shortName: 'Gears 5',
    slug: 'gears-5',
    genre: 'Arena Shooter',
    icon: '⚙️',
    accent: '#f43f5e',
    platforms: XBOX_CROSSPLAY,
    gamertagType: 'xbox',
    twitchCategoryId: '',
    queueBase: 141,
    category: 'tactical',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Gnashers Only Execution',
        'GNASHERS · 1V1',
        ['Custom Private Lobby', 'Gnashers Only', 'First to 7 Rounds', 'Twitch Stream Required'],
        'Custom Private Lobby Execution with Gnashers only. First to 7 rounds wins.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Gnashers Execution',
        'GNASHERS · 2V2',
        ['Custom Private Lobby', 'Gnashers Only', 'First to 7 Rounds', 'Twitch Stream Required'],
        'Custom Private Lobby 2v2 Execution with Gnashers only. First to 7 rounds wins.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
    ],
  },
  {
    id: 'rogue-company',
    name: 'Rogue Company',
    shortName: 'Rogue Company',
    slug: 'rogue-company',
    genre: 'Arena Shooter',
    icon: '💠',
    accent: '#fbbf24',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'ingame',
    twitchCategoryId: '',
    queueBase: 118,
    category: 'tactical',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Wingman Strikeout',
        'STRIKEOUT · 1V1',
        ['Custom Match', 'Standard Rules', 'Twitch Stream Required'],
        'Custom Match 1v1 Wingman Strikeout with Standard Rules.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Wingman Strikeout',
        'STRIKEOUT · 2V2',
        ['Custom Match', 'Standard Rules', 'Twitch Stream Required'],
        'Custom Match 2v2 Wingman Strikeout with Standard Rules.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
      match(
        '2v2 Demolition',
        'DEMOLITION · 2V2',
        ['Custom Match', 'Standard Rules', 'Twitch Stream Required'],
        'Custom Match 2v2 Demolition with Standard Rules.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
    ],
  },
  {
    id: 'arc-raiders',
    name: 'ARC Raiders',
    shortName: 'ARC Raiders',
    slug: 'arc-raiders',
    genre: 'Extraction Shooter',
    icon: '🛰️',
    accent: '#fb923c',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'embark',
    twitchCategoryId: '',
    queueBase: 226,
    category: 'tactical',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '1v1 Free-Kit Extraction Race',
        'FREE-KIT · 1V1',
        [
          'Public Raid Queue',
          'Free Kits Mandatory',
          'Ceasefire/Friendly Map Modifiers Banned',
          'Show Post-Raid Summary on Twitch',
        ],
        'Public Raid Queue with free kits. Total loot value + KO points wins; show the Post-Raid Summary on Twitch.',
      ),
      killer(
        '2v2 Free-Kit Extraction Race',
        'FREE-KIT · 2V2',
        [
          'Public Raid Queue',
          'Free Kits Mandatory',
          'Ceasefire/Friendly Map Modifiers Banned',
          'Show Post-Raid Summary on Twitch',
        ],
        'Public Raid Queue 2v2 extraction race with free kits. Total loot value + KO points wins.',
        { teamSize: 2 },
      ),
      killer(
        '3v3 Free-Kit Extraction Race',
        'FREE-KIT · 3V3',
        [
          'Public Raid Queue',
          'Free Kits Mandatory',
          'Ceasefire/Friendly Map Modifiers Banned',
          'Show Post-Raid Summary on Twitch',
        ],
        'Public Raid Queue 3v3 extraction race with free kits. Total loot value + KO points wins.',
      ),
      killer(
        '3-Raid Survival & Damage Challenge',
        '3-RAID SURVIVAL',
        [
          'Public Raid Queue',
          'Free Kits Mandatory',
          'Ceasefire/Friendly Map Modifiers Banned',
          '3 Raids · Survival & Damage',
          'Show Post-Raid Summary on Twitch',
        ],
        'Public Raid Queue over 3 raids. Free kits mandatory; survival plus damage decides the winner.',
      ),
    ],
  },
  {
    id: 'marvel-rivals',
    name: 'Marvel Rivals',
    shortName: 'Marvel Rivals',
    slug: 'marvel-rivals',
    genre: 'Hero Shooter',
    icon: '🦸',
    accent: '#ff4d6d',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'marvel',
    twitchCategoryId: '',
    queueBase: 412,
    category: 'tactical',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Doom Match / Custom Arena',
        'DOOM MATCH · 1V1',
        ['Custom Game (1v1)', 'Doom Match / Custom Arena', 'Twitch Stream Required'],
        'Custom Game 1v1 Doom Match or Custom Arena. Highest score wins.',
      ),
      killer(
        '1v1 Public Quick-Play Kill & Damage Race',
        'QUICK-PLAY · 1V1',
        ['Public Queue (Kill/Damage Race)', '1v1 Kill & Damage Race', 'Twitch Stream Required'],
        'Public Quick-Play 1v1 Kill & Damage Race. Highest kills and damage wins.',
      ),
      killer(
        '2v2 Public Quick-Play Kill & Damage Race',
        'QUICK-PLAY · 2V2',
        ['Public Queue (Kill/Damage Race)', '2v2 Kill & Damage Race', 'Twitch Stream Required'],
        'Public Quick-Play 2v2 Kill & Damage Race. Combined team kills and damage wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'overwatch2',
    name: 'Overwatch 2',
    shortName: 'Overwatch 2',
    slug: 'overwatch-2',
    genre: 'Hero Shooter',
    icon: '🕹️',
    accent: '#f59e0b',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'battletag',
    twitchCategoryId: '515025',
    queueBase: 371,
    category: 'tactical',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Mystery Duel / Mirror Deathmatch',
        'MYSTERY DUEL',
        ['Custom Game Lobby', 'Mystery Duel / Mirror Deathmatch', 'Twitch Stream Required'],
        'Custom Game Lobby 1v1 Mystery Duel or Mirror Deathmatch. Most eliminations wins.',
      ),
      match(
        '2v2 Elimination',
        'ELIMINATION · 2V2',
        ['Custom Game Lobby', '2v2 Elimination', 'Twitch Stream Required'],
        'Custom Game Lobby 2v2 Elimination. First team to win the rounds takes the match.',
        { teamSize: 2 },
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 4: Battle Royales & Car Soccer (Tier 2)                    */
  /* ------------------------------------------------------------------ */
  {
    id: 'fortnite',
    name: 'Fortnite',
    shortName: 'Fortnite',
    slug: 'fortnite',
    genre: 'Battle Royale',
    icon: '🌪️',
    accent: '#a78bfa',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'epic',
    twitchCategoryId: '33214',
    queueBase: 648,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '2v2 Public Squads Kill Race (Uncapped)',
        'SQUADS · 2V2',
        FORTNITE_PILLS,
        'Public Squads lobby for two duos. Minimum 250 account matches, no Mobile/Switch. Uncapped combined team kills wins.',
        { teamSize: 2 },
      ),
      killer(
        '1v1 Reload Kill Race (Bo1 or Bo3)',
        'RELOAD · 1V1',
        [...FORTNITE_PILLS, 'Best of 1 or 3'],
        'Public Reload lobby. Minimum 250 account matches, no Mobile/Switch. Best of 1 or 3; most kills wins.',
      ),
      killer(
        '1v1 Zero Build Kill Race (Bo1 or Bo3)',
        'ZERO BUILD · 1V1',
        [...FORTNITE_PILLS, 'Best of 1 or 3'],
        'Public Zero Build lobby. Minimum 250 account matches, no Mobile/Switch. Best of 1 or 3; most kills wins.',
      ),
    ],
  },
  {
    id: 'apex',
    name: 'Apex Legends',
    shortName: 'Apex Legends',
    slug: 'apex-legends',
    genre: 'Battle Royale',
    icon: '🪂',
    accent: '#eab308',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'apex',
    twitchCategoryId: '511224',
    queueBase: 334,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '1v1 Firing Range Duel (First to 10)',
        'FIRING RANGE',
        ['Firing Range (1v1)', 'First to 10 Kills', 'Twitch Stream Required'],
        'Firing Range 1v1 duel. First to 10 kills wins.',
        { matchTimerMins: 45 },
      ),
      killer(
        '2v2 Public Trios Kill & Damage Race',
        'TRIOS · 2V2',
        ['Public Same-Squad Queue (2v2)', 'Kill & Damage Race', 'Twitch Stream Required'],
        'Public Trios same-squad queue for two duos. Combined kills and damage wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'pubg',
    name: 'PUBG: BATTLEGROUNDS',
    shortName: 'PUBG',
    slug: 'pubg-battlegrounds',
    genre: 'Battle Royale',
    icon: '🍗',
    accent: '#facc15',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'pubg',
    twitchCategoryId: '493057',
    queueBase: 296,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '2v2 Same-Squad Kill Race',
        'KILL RACE · 2V2',
        ['Public Lobby Only', 'Custom Games Banned', 'No Separate-Squad Queue Sniping', 'Twitch Stream Required'],
        'Public lobby 2v2 same-squad kill race. Combined team kills wins.',
        { teamSize: 2 },
      ),
      killer(
        '1v1 3-Game Solo Kill + Placement',
        '3-GAME SOLO',
        [
          'Public Lobby Only',
          'Custom Games Banned',
          'No Separate-Squad Queue Sniping',
          '3 Games · Kill + Placement Points',
          'Twitch Stream Required',
        ],
        'Public lobby 3-game solo series. Combined kill and placement points decide the winner.',
      ),
    ],
  },
  {
    id: 'bf6',
    name: 'Battlefield 6: Redsec',
    shortName: 'Battlefield 6',
    slug: 'battlefield-6-redsec',
    genre: 'Battle Royale',
    icon: '💥',
    accent: '#ff8a3d',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'ea',
    twitchCategoryId: '1023124806',
    queueBase: 512,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '2v2 Same-Squad Kill & Score Race',
        'KILL + SCORE · 2V2',
        ['Public Lobby Only', 'Twitch Stream Required'],
        'Battlefield 6: Redsec public lobby 2v2 same-squad race. Combined kills and score wins.',
        { teamSize: 2 },
      ),
      killer(
        '1v1 Solo Kill Challenge',
        'SOLO KILL CHALLENGE',
        ['Public Lobby Only', 'Twitch Stream Required'],
        'Battlefield 6: Redsec public lobby 1v1 solo kill challenge. Most kills wins.',
      ),
    ],
  },
  {
    id: 'rocket-league',
    name: 'Rocket League',
    shortName: 'Rocket League',
    slug: 'rocket-league',
    genre: 'Car Soccer',
    icon: '🚗',
    accent: '#0ea5e9',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'epic',
    twitchCategoryId: '460630',
    queueBase: 287,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Soccar',
        'SOCCAR · 1V1',
        ['Private Match (Name/Password)', '5-Min Match', 'Default Mutators', 'Twitch Stream Required'],
        'Private Match Soccar (Name/Password). 5-minute match, Default Mutators.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Soccar',
        'SOCCAR · 2V2',
        ['Private Match (Name/Password)', '5-Min Match', 'Default Mutators', 'Twitch Stream Required'],
        'Private Match 2v2 Soccar (Name/Password). 5-minute match, Default Mutators.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
      match(
        '1v1 Hoops',
        'HOOPS · 1V1',
        ['Private Match (Name/Password)', '5-Min Match', 'Default Mutators', 'Twitch Stream Required'],
        'Private Match Hoops (Name/Password). 5-minute match, Default Mutators.',
        { matchTimerMins: 45 },
      ),
    ],
  },
  {
    id: 'fall-guys',
    name: 'Fall Guys',
    shortName: 'Fall Guys',
    slug: 'fall-guys',
    genre: 'Party Battle Royale',
    icon: '🫧',
    accent: '#ec4899',
    platforms: ['Crossplay', 'PC', 'PlayStation 5', 'Xbox Series X/S'],
    gamertagType: 'epic',
    twitchCategoryId: '509659',
    queueBase: 233,
    category: 'br',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Public Show Survival Race',
        'SURVIVAL · 1V1',
        ['Public Squads/Duos Lobby', 'Twitch Stream Required'],
        'Public Squads/Duos lobby 1v1 survival race. Furthest round reached wins.',
      ),
      match(
        '2v2 Public Show Survival Race',
        'SURVIVAL · 2V2',
        [
          'Public Squads/Duos Lobby',
          'Furthest Round Reached',
          'Crown Tiebreaker',
          'Twitch Stream Required',
        ],
        'Public Squads/Duos lobby 2v2 survival race. Furthest round reached wins; crown is the tiebreaker.',
        { teamSize: 2 },
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 5: Fighting Games                                          */
  /* ------------------------------------------------------------------ */
  {
    id: 'mk1',
    name: 'Mortal Kombat 1',
    shortName: 'Mortal Kombat 1',
    slug: 'mortal-kombat-1',
    genre: 'Fighting',
    icon: '🐉',
    accent: '#f97316',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'wbgames',
    twitchCategoryId: '',
    queueBase: 264,
    category: 'fighting',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      fight(
        '1v1 Versus (Best of 3 Sets)',
        'BEST OF 3',
        ['Private Versus', 'Tournament Mode ON', '90-Second Timer'],
        'Private Versus. Tournament Mode ON, 90-second timer. Best of 3 sets wins.',
      ),
      fight(
        '1v1 Versus (Best of 5 Sets)',
        'BEST OF 5',
        ['Private Versus', 'Tournament Mode ON', '90-Second Timer'],
        'Private Versus. Tournament Mode ON, 90-second timer. Best of 5 sets wins.',
      ),
    ],
  },
  {
    id: 'sf6',
    name: 'Street Fighter 6',
    shortName: 'Street Fighter 6',
    slug: 'street-fighter-6',
    genre: 'Fighting',
    icon: '🥋',
    accent: '#fde047',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'capcom',
    twitchCategoryId: '',
    queueBase: 312,
    category: 'fighting',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      fight(
        '1v1 Custom Room (First to 3 Matches)',
        'FIRST TO 3',
        ['Custom Room', '99-Second Timer', 'Modern or Classic Controls Allowed'],
        'Custom Room. 99-second timer, Modern or Classic controls allowed. First to 3 matches wins.',
      ),
      fight(
        '1v1 Custom Room (First to 5 Matches)',
        'FIRST TO 5',
        ['Custom Room', '99-Second Timer', 'Modern or Classic Controls Allowed'],
        'Custom Room. 99-second timer, Modern or Classic controls allowed. First to 5 matches wins.',
      ),
    ],
  },
  {
    id: 'tekken8',
    name: 'Tekken 8',
    shortName: 'Tekken 8',
    slug: 'tekken-8',
    genre: 'Fighting',
    icon: '👊',
    accent: '#c084fc',
    platforms: PC_CONSOLE_CROSSPLAY,
    gamertagType: 'tekken',
    twitchCategoryId: '',
    queueBase: 278,
    category: 'fighting',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      fight(
        '1v1 Player Match (First to 3 Sets)',
        'FIRST TO 3 SETS',
        ['Player Match Session', '60-Second Timer'],
        'Player Match Session. 60-second timer, 3 rounds per set. First to 3 sets wins.',
      ),
    ],
  },
  {
    id: 'brawlhalla',
    name: 'Brawlhalla',
    shortName: 'Brawlhalla',
    slug: 'brawlhalla',
    genre: 'Fighting',
    icon: '⚔️',
    accent: '#7df9ff',
    platforms: ['PlayStation 5', 'PlayStation 4', 'Xbox Series X/S', 'PC', 'Crossplay'],
    gamertagType: 'brawlhalla',
    twitchCategoryId: '',
    queueBase: 187,
    category: 'fighting',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      fight(
        '1v1 Tournament Standard',
        'TOURNAMENT · 1V1',
        ['Custom Online Room', '3 Stocks', '8-Min Timer', 'Gadgets OFF'],
        'Custom Online Room 1v1 Tournament Standard. 3 stocks, 8-minute timer, Gadgets OFF.',
      ),
      fight(
        '2v2 Competitive',
        'COMPETITIVE · 2V2',
        ['Custom Online Room', '3 Stocks', '8-Min Timer', 'Gadgets OFF'],
        'Custom Online Room 2v2 Competitive. 3 stocks, 8-minute timer, Gadgets OFF.',
        { teamSize: 2 },
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 6: PC Competitive MOBAs & Tactical (Tier 2)                */
  /* ------------------------------------------------------------------ */
  {
    id: 'valorant',
    name: 'VALORANT',
    shortName: 'VALORANT',
    slug: 'valorant',
    genre: 'Tactical Shooter',
    icon: '🎯',
    accent: '#ff4655',
    platforms: ['PC'],
    gamertagType: 'riot',
    twitchCategoryId: '516575',
    queueBase: 356,
    category: 'moba',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Skirmish / Custom Aim Duel',
        'AIM DUEL · 1V1',
        ['Custom Game', 'First to 13 Rounds', 'Tournament Mode ON', 'Cheats OFF', 'Twitch Stream Required'],
        'Custom Game 1v1 Skirmish / Custom Aim Duel. Tournament Mode ON, Cheats OFF. First to 13 rounds wins.',
        { matchTimerMins: 75 },
      ),
      match(
        '2v2 Spike Rush / Custom',
        'SPIKE RUSH · 2V2',
        ['Custom Game', 'Tournament Mode ON', 'Cheats OFF', 'Twitch Stream Required'],
        'Custom Game 2v2 Spike Rush. Tournament Mode ON, Cheats OFF. Highest score wins.',
        { teamSize: 2, matchTimerMins: 75 },
      ),
    ],
  },
  {
    id: 'lol',
    name: 'League of Legends',
    shortName: 'League of Legends',
    slug: 'league-of-legends',
    genre: 'MOBA',
    icon: '🧙',
    accent: '#c8aa6e',
    platforms: ['PC'],
    gamertagType: 'riot',
    twitchCategoryId: '21779',
    queueBase: 241,
    category: 'moba',
    riskTier: 2,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Howling Abyss',
        'HOWLING ABYSS',
        [
          'Custom Blind/Draft Pick on Howling Abyss',
          'First Blood, 100 CS, or First Tower Wins',
          'Twitch Stream Required',
        ],
        'Custom Blind/Draft Pick on Howling Abyss. First Blood, 100 CS, or First Tower wins.',
        { matchTimerMins: 75 },
      ),
    ],
  },

  /* ------------------------------------------------------------------ */
  /* Category 7: Mobile & Cross-Platform Casual Titles                   */
  /* ------------------------------------------------------------------ */
  {
    id: 'cod-mobile',
    name: 'Call of Duty: Mobile',
    shortName: 'CoD Mobile',
    slug: 'cod-mobile',
    genre: 'Mobile Shooter',
    icon: '📱',
    accent: '#00e5ff',
    platforms: ['Crossplay'],
    gamertagType: 'codmobile',
    twitchCategoryId: '',
    queueBase: 205,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Search & Destroy',
        '1V1 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '2v2 Search & Destroy',
        '2V2 S&D',
        ['Private Match', COD_SD_WIN_PILL, 'Twitch Stream Required'],
        COD_SD_DESCRIPTION,
        { matchTimerMins: 45, teamSize: 2, teamSizes: COD_SD_TEAM_SIZES },
      ),
      match(
        '1v1 Gunfight',
        'GUNFIGHT',
        ['Private Room', 'First to 6 Rounds'],
        'Private Room Gunfight. First to 6 round wins takes the match.',
        { matchTimerMins: 45 },
      ),
    ],
  },
  {
    id: 'warzone-mobile',
    name: 'Call of Duty: Warzone Mobile',
    shortName: 'Warzone Mobile',
    slug: 'cod-warzone-mobile',
    genre: 'Mobile Battle Royale',
    icon: '📲',
    accent: '#f59e0b',
    platforms: ['Crossplay'],
    gamertagType: 'activision',
    twitchCategoryId: '',
    queueBase: 219,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '1v1 Battle Royale Kill Race',
        'BR KILL RACE · 1V1',
        ['Public Lobby Only', 'Uncapped Kills'],
        'Warzone Mobile public lobby 1v1 Battle Royale kill race. Uncapped kills; most kills wins.',
      ),
      killer(
        '2v2 Battle Royale Kill Race',
        'BR KILL RACE · 2V2',
        ['Public Lobby Only', 'Uncapped Kills'],
        'Warzone Mobile public lobby 2v2 Battle Royale kill race. Uncapped combined team kills wins.',
        { teamSize: 2 },
      ),
    ],
  },
  {
    id: 'pubg-mobile',
    name: 'PUBG Mobile',
    shortName: 'PUBG Mobile',
    slug: 'pubg-mobile',
    genre: 'Mobile Battle Royale',
    icon: '🍗',
    accent: '#fb923c',
    platforms: ['Crossplay'],
    gamertagType: 'pubgmobile',
    twitchCategoryId: '',
    queueBase: 176,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      killer(
        '2v2 Same-Squad Kill Race',
        'KILL RACE · 2V2',
        ['Public Squad (Kill Race)'],
        'Public Squad 2v2 same-squad kill race. Combined team kills wins.',
        { teamSize: 2 },
      ),
      killer(
        '1v1 Warehouse Team Deathmatch',
        'WAREHOUSE TDM',
        ['Room Card (Warehouse TDM)'],
        'Room Card 1v1 Warehouse Team Deathmatch. Most kills wins.',
        { matchTimerMins: 45 },
      ),
    ],
  },
  {
    id: 'clash-royale',
    name: 'Clash Royale',
    shortName: 'Clash Royale',
    slug: 'clash-royale',
    genre: 'Mobile Strategy',
    icon: '👑',
    accent: '#3b82f6',
    platforms: ['Crossplay'],
    gamertagType: 'playertag',
    twitchCategoryId: '',
    queueBase: 143,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Friendly Battle (Best of 3)',
        'FRIENDLY · BO3',
        ['Friendly Battle', 'Tournament Standard Level 11 Cap'],
        'Friendly Battle under the Tournament Standard Level 11 cap. Best of 3 wins.',
        { matchTimerMins: 45 },
      ),
    ],
  },
  {
    id: 'brawl-stars',
    name: 'Brawl Stars',
    shortName: 'Brawl Stars',
    slug: 'brawl-stars',
    genre: 'Mobile Arena',
    icon: '⭐',
    accent: '#fde047',
    platforms: ['Crossplay'],
    gamertagType: 'playertag',
    twitchCategoryId: '',
    queueBase: 161,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Friendly Battle (Best of 3)',
        'FRIENDLY · 1V1',
        ['Friendly Battle', 'Knockout or Brawl Ball'],
        'Friendly Battle in Knockout or Brawl Ball. Best of 3 wins.',
        { matchTimerMins: 45 },
      ),
      match(
        '2v2 Friendly Battle (Best of 3)',
        'FRIENDLY · 2V2',
        ['Friendly Battle', 'Knockout or Brawl Ball'],
        '2v2 Friendly Battle in Knockout or Brawl Ball. Best of 3 wins.',
        { matchTimerMins: 45, teamSize: 2 },
      ),
    ],
  },
  {
    id: '8ball-pool',
    name: '8 Ball Pool',
    shortName: '8 Ball Pool',
    slug: '8-ball-pool',
    genre: 'Mobile Sports',
    icon: '🎱',
    accent: '#16a34a',
    platforms: ['Crossplay'],
    gamertagType: 'pool',
    twitchCategoryId: '',
    queueBase: 127,
    category: 'mobile',
    riskTier: 1,
    restrictedTeams: [],
    restrictedTeamsEnabled: false,
    formats: [
      match(
        '1v1 Play With Friends (Best of 3)',
        'FRIENDS · BO3',
        ['Play With Friends', 'London/Jakarta/Toronto Guideline Rules'],
        'Play With Friends under London / Jakarta / Toronto Guideline Rules. Best of 3 wins.',
        { matchTimerMins: 45 },
      ),
      match(
        '1v1 Play With Friends (Best of 5)',
        'FRIENDS · BO5',
        ['Play With Friends', 'London/Jakarta/Toronto Guideline Rules'],
        'Play With Friends under London / Jakarta / Toronto Guideline Rules. Best of 5 wins.',
        { matchTimerMins: 45 },
      ),
    ],
  },
];

export const CATALOG_BY_GAME: Record<string, CatalogGame> = Object.fromEntries(
  GAME_CATALOG.map((game) => [game.id, game]),
);

/** Look up a seeded format card by game + format name. */
export function catalogFormat(gameId: string, name: string): CatalogFormat | null {
  return CATALOG_BY_GAME[gameId]?.formats.find((format) => format.name === name) ?? null;
}

/** Rule pills for a format, falling back to the catalog when config is missing. */
export function rulePillsFor(gameId: string, name: string): string[] {
  return catalogFormat(gameId, name)?.rulePills ?? [];
}

/** Badge pill for a format, falling back to the catalog when config is missing. */
export function badgeFor(gameId: string, name: string): string {
  return catalogFormat(gameId, name)?.badge ?? '';
}

/** True for Moderate-Risk (Tier 2) titles that must show the non-affiliation disclaimer. */
export function isModerateRisk(game?: { riskTier?: GameRiskTier } | null): boolean {
  return game?.riskTier === 2;
}

/** Disclaimer copy for a game: its own disclaimer, or the standard catalog copy for Tier 2. */
export function disclaimerFor(game?: { riskTier?: GameRiskTier; disclaimer?: string } | null): string {
  if (!isModerateRisk(game)) return '';
  const custom = typeof game?.disclaimer === 'string' ? game.disclaimer.trim() : '';
  return custom || NON_AFFILIATION_DISCLAIMER;
}

/** Human list of banned teams: "A and B" or "A, B and C". */
export function restrictedTeamsSummary(teams: string[]): string {
  const clean = teams.map((team) => team.trim()).filter(Boolean);
  if (clean.length <= 1) return clean[0] ?? '';
  if (clean.length === 2) return `${clean[0]} and ${clean[1]}`;
  return `${clean.slice(0, -1).join(', ')} and ${clean[clean.length - 1]}`;
}

export function accountNoun(key: AccountKey): string {
  switch (key) {
    case 'activision':
      return 'Activision ID';
    case 'epic':
      return 'Epic Display Name';
    case 'ea':
      return 'EA ID';
    case 'psn':
      return 'PlayStation Network ID';
    case 'xbox':
      return 'Xbox Gamertag';
    case '2k':
      return '2K Account / PSN / Xbox Gamertag';
    case 'mlb':
      return 'PSN / Xbox Gamertag / MLB The Show ID';
    case 'sports':
      return 'PSN / Xbox Gamertag / EA ID / 2K ID';
    case 'ubisoft':
      return 'Ubisoft Connect ID';
    case 'ingame':
      return 'In-Game Display Name';
    case 'embark':
      return 'Embark ID';
    case 'marvel':
      return 'In-Game UID / Username';
    case 'battletag':
      return 'BattleTag';
    case 'apex':
      return 'EA / In-Game Display Name';
    case 'pubg':
      return 'PUBG In-Game Nickname';
    case 'wbgames':
      return 'WB Games / Platform ID';
    case 'capcom':
      return 'Capcom ID / Fighter Name';
    case 'tekken':
      return 'Tekken ID';
    case 'brawlhalla':
      return 'In-Game Username';
    case 'riot':
      return 'Riot ID + Tagline';
    case 'codmobile':
      return 'UID / In-Game Name';
    case 'pubgmobile':
      return 'Character ID';
    case 'playertag':
      return 'Player Tag #';
    case 'pool':
      return 'Unique ID';
    default:
      return 'platform ID';
  }
}
