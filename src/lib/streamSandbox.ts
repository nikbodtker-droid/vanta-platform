import { money, round2 } from './format';
import { formatRulePills, formatsForGame as builderFormatsForGame } from './platform';
import { GAME_CATALOG, accountNoun } from '../data/gameCatalog';
import { twitchSourceEmbedParam, twitchSourceLabel, twitchSourceStartSeconds, type TwitchSource } from './twitch';
import type { WatchSlot } from './watch';
import type { AccountKey, FormatScoreType, H2hFormat } from '../types';

/**
 * Owner-only AI Stream Sandbox: pure rules, scoring and prize math.
 *
 * Nothing in this file touches wallets, real matches, escrow or prize payments. Every
 * helper is deterministic for the given inputs so the inspector and tests can
 * audit the same numbers the preview scoreboard shows.
 */

export const SANDBOX_TICK_MS = 3000;
export const SANDBOX_LOG_LIMIT = 240;
export const PLACEMENT_MAX = 20;
/** Game pre-selected when the sandbox opens (when that title exists in the builder). */
export const PREFERRED_SANDBOX_GAME_ID = 'warzone';
/** Win condition id that switches scoring to kills + placement points. */
export const PLACEMENT_WIN_CONDITION_ID = 'kills-placement';

/** Scoring mode used by the sandbox math, derived from the linked builder format card. */
export type SandboxFormat = 'h2h-1v1' | 'h2h-2v2' | 'br-points';
export type SandboxMetric = 'kills' | 'rounds' | 'points' | 'score';
export type SandboxMode = 'embed' | 'real' | 'vision';
/** 'hud' = a real kill read from the video HUD by the local AI reader (Real HUD Read mode). */
export type SandboxEventSource = 'manual' | 'hud';
export type SandboxPhase = 'idle' | 'running' | 'paused';
export type SandboxLogKind = 'score' | 'calc' | 'anticheat' | 'payout' | 'system' | 'endpoint' | 'setup';

export type SandboxWinSource = 'rule-pill' | 'format-default' | 'sandbox-target' | 'sandbox-placement';

export interface SandboxWinCondition {
  id: string;
  label: string;
  target: number | null;
  note: string;
  /** Exact rule pill from the H2H Format Builder when this win condition comes from one. */
  pill: string | null;
  source: SandboxWinSource;
}

export interface SandboxGameRule {
  id: string;
  name: string;
  icon: string;
  accent: string;
  metric: SandboxMetric;
  /** Button unit, e.g. "Kill" or "Round". */
  unit: string;
  /** Capitalized plural used in formulas and vision readouts. */
  unitPlural: string;
  /** Scoreboard unit for head-to-head games. */
  metricLabel: string;
  killPoints: number;
  placementPoints: number[];
  placementSummary: string;
  killRuleSummary: string;
  supportsBattleRoyale: boolean;
  gamertagPlaceholder: string;
  gamertagHelp: string;
}

/** Minimal builder game record (db.games entry, or the bundled catalog fallback). */
export interface SandboxBuilderGame {
  id: string;
  name: string;
  shortName?: string;
  icon?: string;
  accent?: string;
  gamertagType?: AccountKey | string;
  status?: string;
}

/** Builder format card fields used by the sandbox (db.h2hFormats entry). */
export interface SandboxFormatCard {
  id: string;
  gameId: string;
  name: string;
  badge: string;
  description: string;
  rulePills: string[];
  teamSize: number;
  scoreType: FormatScoreType;
  /** True when the builder has no active card for the game and H2H fell back to built-in cards. */
  isFallback: boolean;
}

export const BR_WIN_CONDITION: SandboxWinCondition = {
  id: PLACEMENT_WIN_CONDITION_ID,
  label: 'Kills + Placement Points',
  target: null,
  note: 'Highest total when both placements are set',
  pill: null,
  source: 'sandbox-placement',
};

const WARZONE_PLACEMENT_POINTS = [12, 10, 8, 6, 5, 4, 3, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const FORTNITE_PLACEMENT_POINTS = [10, 7, 5, 3, 2, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
const APEX_PLACEMENT_POINTS = [12, 9, 7, 5, 4, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

type PlacementPreset = 'warzone' | 'fortnite' | 'apex';

interface SandboxRulePreset {
  metric: SandboxMetric;
  unit: string;
  unitPlural: string;
  metricLabel: string;
  killRuleSummary: string;
  placement: PlacementPreset | null;
}

const KILL_RACE_PRESET: SandboxRulePreset = {
  metric: 'kills',
  unit: 'Kill',
  unitPlural: 'Kills',
  metricLabel: 'KILLS',
  killRuleSummary: 'Each kill = 1 pt',
  placement: null,
};

const SCORE_PRESET: SandboxRulePreset = {
  metric: 'score',
  unit: 'Score',
  unitPlural: 'Scores',
  metricLabel: 'SCORE',
  killRuleSummary: 'Each score = 1 pt',
  placement: null,
};

const ROUNDS_PRESET: SandboxRulePreset = {
  metric: 'rounds',
  unit: 'Round',
  unitPlural: 'Rounds',
  metricLabel: 'ROUNDS',
  killRuleSummary: 'Each round = 1 pt',
  placement: null,
};

const NBA_PRESET: SandboxRulePreset = {
  metric: 'points',
  unit: 'Point',
  unitPlural: 'Points',
  metricLabel: 'PTS',
  killRuleSummary: 'Each point = 1 pt',
  placement: null,
};

const GOAL_PRESET: SandboxRulePreset = {
  metric: 'score',
  unit: 'Goal',
  unitPlural: 'Goals',
  metricLabel: 'GOALS',
  killRuleSummary: 'Each goal = 1 pt',
  placement: null,
};

const GRIDIRON_PRESET: SandboxRulePreset = {
  metric: 'score',
  unit: 'Score',
  unitPlural: 'Scores',
  metricLabel: 'SCORE',
  killRuleSummary: 'Each scoring play = 1 pt',
  placement: null,
};

const RUN_PRESET: SandboxRulePreset = {
  metric: 'score',
  unit: 'Run',
  unitPlural: 'Runs',
  metricLabel: 'RUNS',
  killRuleSummary: 'Each run = 1 pt',
  placement: null,
};

function brKillsPreset(placement: PlacementPreset): SandboxRulePreset {
  return { ...KILL_RACE_PRESET, placement };
}

/** Scoring rules per builder game id. Unknown games fall back by the format card scoring type. */
const RULE_PRESETS: Record<string, SandboxRulePreset> = {
  warzone: brKillsPreset('warzone'),
  bf6: brKillsPreset('warzone'),
  fortnite: brKillsPreset('fortnite'),
  apex: brKillsPreset('apex'),
  pubg: brKillsPreset('warzone'),
  'warzone-mobile': brKillsPreset('warzone'),
  'pubg-mobile': brKillsPreset('apex'),
  'arc-raiders': KILL_RACE_PRESET,
  'marvel-rivals': KILL_RACE_PRESET,
  'rocket-league': GOAL_PRESET,
  'fall-guys': SCORE_PRESET,
  r6siege: ROUNDS_PRESET,
  'halo-infinite': KILL_RACE_PRESET,
  gears5: ROUNDS_PRESET,
  'rogue-company': ROUNDS_PRESET,
  overwatch2: ROUNDS_PRESET,
  bo6: ROUNDS_PRESET,
  bo7: ROUNDS_PRESET,
  mw4: ROUNDS_PRESET,
  'cod-legacy': ROUNDS_PRESET,
  'cod-mobile': ROUNDS_PRESET,
  valorant: ROUNDS_PRESET,
  lol: SCORE_PRESET,
  mk1: ROUNDS_PRESET,
  sf6: ROUNDS_PRESET,
  tekken8: ROUNDS_PRESET,
  brawlhalla: ROUNDS_PRESET,
  nba2k27: NBA_PRESET,
  fc27: GOAL_PRESET,
  nhl27: GOAL_PRESET,
  madden27: GRIDIRON_PRESET,
  cfb27: GRIDIRON_PRESET,
  mlb26: RUN_PRESET,
  mlb25: RUN_PRESET,
  pga2k25: SCORE_PRESET,
  ufc6: ROUNDS_PRESET,
  'clash-royale': SCORE_PRESET,
  'brawl-stars': SCORE_PRESET,
  '8ball-pool': SCORE_PRESET,
};

const GAMERTAG_PLACEHOLDERS: Record<string, string> = {
  activision: 'e.g. VantaStriker#1234567',
  epic: 'e.g. VantaStriker',
  ea: 'e.g. VantaStriker',
  psn: 'e.g. VantaStriker',
  xbox: 'e.g. VantaStriker',
  '2k': 'e.g. VantaStriker',
  mlb: 'e.g. VantaStriker',
  sports: 'e.g. VantaStriker',
  ubisoft: 'e.g. VantaStriker.gg',
  riot: 'e.g. VantaStriker#NA1',
  playertag: 'e.g. #VANTA89',
  battletag: 'e.g. VantaStriker#1234',
};

function placementPresetFor(preset: PlacementPreset | null): { points: number[]; summary: string } {
  switch (preset) {
    case 'warzone':
      return {
        points: WARZONE_PLACEMENT_POINTS,
        summary: '1st 12 · 2nd 10 · 3rd 8 · 4th 6 · 5th 5 · 6th 4 · 7th 3 · 8th 2 · 9th–10th 1 · 11th+ 0',
      };
    case 'fortnite':
      return {
        points: FORTNITE_PLACEMENT_POINTS,
        summary: '1st 10 · 2nd 7 · 3rd 5 · 4th 3 · 5th 2 · 6th–10th 1 · 11th+ 0',
      };
    case 'apex':
      return {
        points: APEX_PLACEMENT_POINTS,
        summary: '1st 12 · 2nd 9 · 3rd 7 · 4th 5 · 5th 4 · 6th 3 · 7th 2 · 8th 1 · 9th+ 0',
      };
    default:
      return { points: [], summary: 'No placement points (head-to-head format)' };
  }
}

function gamertagHintFor(source: SandboxBuilderGame): { placeholder: string; help: string } {
  if (source.id === 'r6siege' || source.id === 'r6') {
    return { placeholder: 'e.g. VantaStriker.gg', help: 'Required Ubisoft Connect ID' };
  }
  const raw = typeof source.gamertagType === 'string' ? source.gamertagType : '';
  return {
    placeholder: GAMERTAG_PLACEHOLDERS[raw] ?? 'e.g. VantaStriker',
    help: `Required ${raw ? accountNoun(raw as AccountKey) : 'platform ID'}`,
  };
}

/** Scoring ruleset for a builder game + format card (unit, BR placement table, gamertag hint). */
export function sandboxGameRule(source: SandboxBuilderGame, formatCard?: SandboxFormatCard | null): SandboxGameRule {
  const known = RULE_PRESETS[source.id];
  const killRaceCard = formatCard?.scoreType === 'kill-race';
  // A non-BR card switched to Kill Race counts eliminations; known BR titles keep their BR table.
  const preset = known && !(killRaceCard && !known.placement) ? known : killRaceCard ? KILL_RACE_PRESET : SCORE_PRESET;
  const placement = placementPresetFor(preset.placement);
  const tag = gamertagHintFor(source);
  return {
    id: source.id,
    name: source.name,
    icon: source.icon || '🎮',
    accent: source.accent || '#00f0ff',
    metric: preset.metric,
    unit: preset.unit,
    unitPlural: preset.unitPlural,
    metricLabel: preset.metricLabel,
    killPoints: 1,
    placementPoints: placement.points,
    placementSummary: placement.summary,
    killRuleSummary: preset.killRuleSummary,
    supportsBattleRoyale: preset.placement !== null,
    gamertagPlaceholder: tag.placeholder,
    gamertagHelp: tag.help,
  };
}

/** Games shown in the Game Title select: the owner's builder titles, else the bundled catalog. */
export function sandboxGameOptions(games: SandboxBuilderGame[]): SandboxBuilderGame[] {
  if (Array.isArray(games) && games.length > 0) return games;
  return GAME_CATALOG.map((entry) => ({
    id: entry.id,
    name: entry.name,
    shortName: entry.shortName,
    icon: entry.icon,
    accent: entry.accent,
    gamertagType: entry.gamertagType,
    status: 'active',
  }));
}

export function defaultSandboxGameId(games: SandboxBuilderGame[]): string {
  const options = sandboxGameOptions(games);
  return (
    options.find((game) => game.id === PREFERRED_SANDBOX_GAME_ID)?.id ??
    options.find((game) => game.status !== 'maintenance')?.id ??
    options[0]?.id ??
    PREFERRED_SANDBOX_GAME_ID
  );
}

/** Format cards for a game from the H2H Format Builder (same fallback H2H Match Setup uses). */
export function sandboxFormatCardsFor(formats: H2hFormat[], gameId: string): SandboxFormatCard[] {
  return builderFormatsForGame(formats, gameId).map((format) => ({
    id: format.id,
    gameId: format.gameId,
    name: format.name,
    badge: (format.badge ?? '').trim(),
    description: format.description ?? '',
    rulePills: formatRulePills(format),
    teamSize: Math.min(6, Math.max(1, Math.trunc(Number(format.teamSize) || 1))),
    scoreType: format.scoreType === 'direct' ? 'direct' : 'kill-race',
    isFallback: format.updatedAt === 0,
  }));
}

function ruleSlug(value: string): string {
  return (
    value
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'rule'
  );
}

/**
 * Read a win condition from one H2H Format Builder rule pill.
 * Examples: "Most kills wins", "Combined kills win", "First to 6 wins", "Best of 5 Rounds".
 */
export function parseWinConditionPill(pill: string, game: SandboxGameRule): SandboxWinCondition | null {
  const clean = pill.trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  const lower = clean.toLowerCase();
  const id = `pill:${ruleSlug(clean)}`;
  const unitWords = game.unitPlural.toLowerCase();

  const bestOf = lower.match(/\bbest\s+of\s+(\d+)\b/);
  if (bestOf) {
    const total = Number.parseInt(bestOf[1], 10);
    if (Number.isFinite(total) && total >= 2) {
      const target = Math.ceil(total / 2);
      return {
        id,
        label: clean,
        target,
        note: `First to ${target} ${unitWords} (best of ${total})`,
        pill: clean,
        source: 'rule-pill',
      };
    }
  }

  // Match-winner pill: no round/kill target; whoever wins the overall match (overtime and Win-by-Two included) takes it.
  if (/\bteam\s+to\s+win\s+(?:the\s+)?match\b|\bmatch\s+winner\b|\bwin\s+the\s+(?:overall\s+)?match\b/i.test(lower)) {
    return {
      id,
      label: clean,
      target: null,
      note: 'Whichever player or team wins the overall match (overtime and Win-by-Two rounds count)',
      pill: clean,
      source: 'rule-pill',
    };
  }

  const firstTo = clean.match(/^first\s+to\s+(\d+)\s*(.*)$/i);
  if (firstTo) {
    const target = Number.parseInt(firstTo[1], 10);
    if (Number.isFinite(target) && target > 0) {
      const rest = firstTo[2].trim().replace(/^(?:to\s+)?win(?:s)?(?:\s+the\s+match)?$/i, '').trim();
      return {
        id,
        label: clean,
        target,
        note: `First to ${target} ${rest ? rest.toLowerCase() : unitWords}`,
        pill: clean,
        source: 'rule-pill',
      };
    }
  }

  if (/\b(most|highest|combined|total)\b.*\b(kills?|eliminations?)\b/i.test(lower)) {
    const combined = /\bcombined\b|\bteam\b/i.test(lower);
    return {
      id,
      label: clean,
      target: null,
      note: combined ? 'Highest combined kill total when the match ends' : 'Highest kill total when the match ends',
      pill: clean,
      source: 'rule-pill',
    };
  }

  if (/\b(most|highest)\b.*\b(points?|score|total|rounds?|scores?|goals?|runs?)\b/i.test(lower)) {
    return {
      id,
      label: clean,
      target: null,
      note: 'Highest total when the match ends',
      pill: clean,
      source: 'rule-pill',
    };
  }

  return null;
}

/** Sandbox-only settle targets offered when a linked builder rule has no numeric target. */
const SANDBOX_SETTLE_TARGETS: Record<string, number[]> = {
  warzone: [10, 15, 20],
  bf6: [10, 15, 20],
  fortnite: [10, 15, 20],
  apex: [10, 15, 20],
  bo7: [3, 5, 7],
  mw4: [3, 5, 7],
  r6siege: [3, 5, 7],
  r6: [3, 5, 7],
  'halo-infinite': [15, 25],
  gears5: [3, 5, 7],
  'rogue-company': [3, 5, 7],
  'arc-raiders': [10, 15, 20],
  'marvel-rivals': [10, 15, 20],
  overwatch2: [3, 5, 7],
  nhl27: [3, 5, 8],
  ufc6: [3, 5, 8],
  nba2k27: [11, 21, 30],
  nba2k: [11, 21, 30],
  fc27: [3, 5, 8],
  eafc: [3, 5, 8],
  madden27: [3, 5, 8],
  cfb27: [3, 5, 8],
  madden: [3, 5, 8],
  eafc_madden: [3, 5, 8],
  mlb26: [3, 5, 9],
  mlb25: [3, 5, 9],
  mlb: [3, 5, 9],
  'rocket-league': [3, 5, 8],
  valorant: [3, 5, 7],
  lol: [3, 5, 7],
  'cod-mobile': [3, 5, 7],
  'warzone-mobile': [10, 15, 20],
  'pubg-mobile': [10, 15, 20],
  'clash-royale': [3, 5, 7],
  'brawl-stars': [3, 5, 7],
  '8ball-pool': [3, 5, 7],
  mk1: [3, 5, 7],
  sf6: [3, 5, 7],
  tekken8: [3, 5, 7],
  brawlhalla: [3, 5, 7],
  pga2k25: [9, 18],
};

function sandboxSettleTargetsFor(game: SandboxGameRule): number[] {
  const known = SANDBOX_SETTLE_TARGETS[game.id];
  if (known) return known;
  switch (game.metric) {
    case 'kills':
      return [10, 15, 20];
    case 'rounds':
      return [3, 5, 7];
    case 'points':
      return [11, 21, 30];
    default:
      return [3, 5, 10];
  }
}

/** Short UI suffix for win conditions that are not builder rule pills. */
export function winConditionOptionSuffix(source: SandboxWinSource): string {
  if (source === 'sandbox-target') return ' · sandbox settle target';
  if (source === 'sandbox-placement') return ' · sandbox placement scoring';
  return '';
}

/** One-line source note shown under the Win Condition select. */
export function winConditionSourceLabel(source: SandboxWinSource): string {
  switch (source) {
    case 'rule-pill':
      return 'Rule pill from the H2H Format Builder';
    case 'format-default':
      return 'Derived from the format card scoring type';
    case 'sandbox-target':
      return 'Sandbox settle target — not a builder rule pill';
    case 'sandbox-placement':
      return 'Sandbox placement scoring for Battle Royale titles';
  }
}

/**
 * Win conditions for one builder format card: its win-condition rule pills first, then
 * sandbox settle targets when no pill has a numeric target, then placement scoring for BR cards.
 */
export function winConditionsForCard(game: SandboxGameRule, formatCard: SandboxFormatCard): SandboxWinCondition[] {
  const options: SandboxWinCondition[] = [];
  const seen = new Set<string>();
  for (const pill of formatCard.rulePills) {
    const condition = parseWinConditionPill(pill, game);
    if (!condition || seen.has(condition.id)) continue;
    seen.add(condition.id);
    options.push(condition);
  }
  if (options.length === 0) {
    options.push(
      formatCard.scoreType === 'kill-race'
        ? {
            id: 'highest-kills',
            label: 'Most kills wins',
            target: null,
            note: 'Highest kill total when the match ends',
            pill: null,
            source: 'format-default',
          }
        : {
            id: 'highest-score',
            label: 'Highest score when match ends',
            target: null,
            note: 'Highest total when the match ends',
            pill: null,
            source: 'format-default',
          },
    );
  }
  const hasNumericTarget = options.some((option) => option.target !== null);
  if (!hasNumericTarget) {
    for (const target of sandboxSettleTargetsFor(game)) {
      options.push({
        id: `sandbox-target:first-to-${target}`,
        label: `First to ${target} ${game.unitPlural}`,
        target,
        note: `First to ${target} ${game.unitPlural.toLowerCase()}`,
        pill: null,
        source: 'sandbox-target',
      });
    }
  }
  // Team Deathmatch has no Battle Royale placement, so skip the placement option on those cards.
  const teamDeathmatch = formatCard.rulePills.some((pill) => /\bteam deathmatch\b|\btdm\b|\bgunfight\b/i.test(pill));
  if (game.supportsBattleRoyale && !teamDeathmatch) options.push({ ...BR_WIN_CONDITION });
  return options;
}

/** Sandbox scoring format derived from the linked format card and win condition. */
export function sandboxFormatFor(formatCard: SandboxFormatCard, winCondition: SandboxWinCondition): SandboxFormat {
  if (winCondition.id === PLACEMENT_WIN_CONDITION_ID) return 'br-points';
  return formatCard.teamSize >= 2 ? 'h2h-2v2' : 'h2h-1v1';
}

export function preferredWinCondition(options: SandboxWinCondition[], previousId: string): SandboxWinCondition {
  return options.find((option) => option.id === previousId) ?? options[0];
}

/** Default game, format card and win condition when the sandbox opens (all from the builder). */
export function initialSandboxSelection(
  games: SandboxBuilderGame[],
  formats: H2hFormat[],
): { gameId: string; formatCardId: string; winConditionId: string } {
  const options = sandboxGameOptions(games);
  const gameId = defaultSandboxGameId(options);
  const source = options.find((game) => game.id === gameId) ?? options[0];
  const card = sandboxFormatCardsFor(formats, source.id)[0];
  const game = sandboxGameRule(source, card);
  const win = winConditionsForCard(game, card)[0];
  return { gameId: source.id, formatCardId: card.id, winConditionId: win.id };
}

/* ------------------------------------------------------------------ */
/* Runtime state                                                       */
/* ------------------------------------------------------------------ */

export interface SandboxPlayerRuntime {
  kills: number;
  rounds: number;
  points: number;
  placement: number | null;
}

export interface SandboxRuntimeState {
  phase: SandboxPhase;
  elapsedSeconds: number;
  players: { player1: SandboxPlayerRuntime; player2: SandboxPlayerRuntime };
  winnerSlot: WatchSlot | null;
  suddenDeath: boolean;
}

export interface SandboxContext {
  game: SandboxGameRule;
  /** Scoring mode derived from the format card + win condition. */
  format: SandboxFormat;
  /** Format card selected from the H2H Format Builder (name, rule pills, team size, scoring type). */
  formatCard: SandboxFormatCard;
  winCondition: SandboxWinCondition;
  /** Entry fee per player, in USD. */
  wager: number;
  /** Platform fee percentage, clamped to 0–100. */
  feePct: number;
}

export function createEmptyPlayerRuntime(): SandboxPlayerRuntime {
  return { kills: 0, rounds: 0, points: 0, placement: null };
}

export function createInitialRuntime(): SandboxRuntimeState {
  return {
    phase: 'idle',
    elapsedSeconds: 0,
    players: { player1: createEmptyPlayerRuntime(), player2: createEmptyPlayerRuntime() },
    winnerSlot: null,
    suddenDeath: false,
  };
}

/** Reset scores, placements, winner, clock and phase for a ruleset change. */
export function resetRuntimeForRuleset(state: SandboxRuntimeState): SandboxRuntimeState {
  return {
    ...state,
    phase: 'idle',
    elapsedSeconds: 0,
    players: { player1: createEmptyPlayerRuntime(), player2: createEmptyPlayerRuntime() },
    winnerSlot: null,
    suddenDeath: false,
  };
}

export function eventsBlocked(state: SandboxRuntimeState): boolean {
  return state.winnerSlot !== null;
}

/* ------------------------------------------------------------------ */
/* Scoring, formulas and prize math                                    */
/* ------------------------------------------------------------------ */

export function clampFeePct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, round2(value)));
}

export function clampWager(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return round2(Math.max(0, value));
}

export interface SandboxPayoutBreakdown {
  wagerPerPlayer: number;
  playersPerSide: number;
  totalPlayers: number;
  /** Each side's entry total; the /watch scoreboard shows this as "Entry Fee". */
  sideStake: number;
  totalPot: number;
  feePct: number;
  feeAmount: number;
  netWinnerPayout: number;
  perTeammatePayout: number;
  isTeam: boolean;
}

/**
 * Sandbox prize math:
 *  - Solo (1v1): 2 players × per-player entry fee = prize pool.
 *  - Team format cards (team size 2–5 from the builder): 2 sides × team size × per-player entry fee = prize pool;
 *    the winning side splits the net prize.
 * Fee is always taken from the Total Prize Pool.
 */
export function sandboxPayout(wagerInput: number, feeInput: number, teamSize: number): SandboxPayoutBreakdown {
  const wagerPerPlayer = clampWager(wagerInput);
  const feePct = clampFeePct(feeInput);
  const playersPerSide = Math.min(6, Math.max(1, Math.trunc(Number(teamSize) || 1)));
  const isTeam = playersPerSide >= 2;
  const totalPlayers = playersPerSide * 2;
  const totalPot = round2(wagerPerPlayer * totalPlayers);
  const sideStake = round2(totalPot / 2);
  const feeAmount = round2(totalPot * (feePct / 100));
  const netWinnerPayout = round2(totalPot - feeAmount);
  const perTeammatePayout = round2(netWinnerPayout / playersPerSide);
  return {
    wagerPerPlayer,
    playersPerSide,
    totalPlayers,
    sideStake,
    totalPot,
    feePct,
    feeAmount,
    netWinnerPayout,
    perTeammatePayout,
    isTeam,
  };
}

export function primaryCount(player: SandboxPlayerRuntime, game: SandboxGameRule): number {
  switch (game.metric) {
    case 'kills':
      return player.kills;
    case 'rounds':
      return player.rounds;
    case 'points':
    case 'score':
      return player.points;
  }
}

export function placementPointsFor(game: SandboxGameRule, placement: number | null): number {
  if (placement === null || !Number.isFinite(placement) || placement < 1) return 0;
  return game.placementPoints[Math.trunc(placement) - 1] ?? 0;
}

export function playerScore(game: SandboxGameRule, format: SandboxFormat, player: SandboxPlayerRuntime): number {
  if (format === 'br-points') {
    return round2(player.kills * game.killPoints + placementPointsFor(game, player.placement));
  }
  return round2(primaryCount(player, game));
}

export function scoreForSlot(state: SandboxRuntimeState, ctx: SandboxContext, slot: WatchSlot): number {
  return playerScore(ctx.game, ctx.format, state.players[slot]);
}

export function leaderOfScores(score1: number, score2: number): WatchSlot | null {
  if (score1 === score2) return null;
  return score1 > score2 ? 'player1' : 'player2';
}

export function slotLabel(slot: WatchSlot): 'Player 1' | 'Player 2' {
  return slot === 'player1' ? 'Player 1' : 'Player 2';
}

export function slotShort(slot: WatchSlot): 'P1' | 'P2' {
  return slot === 'player1' ? 'P1' : 'P2';
}

export function ordinal(value: number): string {
  const n = Math.max(1, Math.trunc(value));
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

/** Plain-number formula shown in the inspector and audit log. */
export function formulaLine(prefix: string, ctx: SandboxContext, player: SandboxPlayerRuntime): string {
  const { game, format } = ctx;
  if (format === 'br-points') {
    const kills = player.kills;
    const placementPoints = placementPointsFor(game, player.placement);
    const placementText =
      player.placement !== null
        ? `${ordinal(player.placement)} Place (${placementPoints} ${placementPoints === 1 ? 'pt' : 'pts'})`
        : 'Placement pending (0 pts)';
    const total = playerScore(game, format, player);
    return `${prefix}: ${kills} ${kills === 1 ? 'Kill' : 'Kills'} × ${game.killPoints} pt + ${placementText} = ${total} Total ${total === 1 ? 'Point' : 'Points'}`;
  }
  const count = primaryCount(player, game);
  const unit = count === 1 ? game.unit : game.unitPlural;
  return `${prefix}: ${count} ${unit} × 1 pt = ${count} ${count === 1 ? 'Point' : 'Points'}`;
}

export function standingsText(state: SandboxRuntimeState, ctx: SandboxContext): string {
  const s1 = scoreForSlot(state, ctx, 'player1');
  const s2 = scoreForSlot(state, ctx, 'player2');
  if (s1 === s2) {
    if (ctx.format === 'br-points' && (state.players.player1.placement === null || state.players.player2.placement === null)) {
      return `Tied ${s1}–${s2} (placements pending)`;
    }
    return `Tied ${s1}–${s2}`;
  }
  const leader = s1 > s2 ? 'Player 1' : 'Player 2';
  return `${leader} leads ${Math.max(s1, s2)}–${Math.min(s1, s2)}`;
}

export function rulesetSummary(ctx: SandboxContext): string {
  const { game, formatCard, winCondition } = ctx;
  const pills = formatCard.rulePills.length > 0 ? ` Rule pills: ${formatCard.rulePills.join(' · ')}.` : '';
  if (ctx.format === 'br-points' && game.supportsBattleRoyale) {
    return `${game.killRuleSummary} + placement bonus (${game.placementSummary}).${pills} Win condition: ${winCondition.label} — ${winCondition.note}.`;
  }
  return `${game.killRuleSummary}.${pills} Win condition: ${winCondition.label}${winCondition.target !== null ? ` (${winCondition.note})` : ''}.`;
}

export function winConditionHint(ctx: SandboxContext): string {
  const { format, winCondition, formatCard } = ctx;
  if (format === 'br-points') {
    return 'Kills score live. Press Set Placement to apply placement points and settle the highest total.';
  }
  if (winCondition.target !== null) {
    return `The automatic Winner Banner appears the moment a player reaches ${winCondition.target}. Use the +1 buttons or Trigger Win for a quick test. On a tie it arms sudden death.`;
  }
  if (winCondition.source === 'format-default') {
    return `This format card (“${formatCard.name}”) has no win-condition rule pill, so the match settles on the highest total: press Trigger Win to declare the current leader, or add a rule pill in H2H Format Builder. A tie arms sudden death.`;
  }
  return `“${winCondition.label}” has no fixed point target: press Trigger Win to declare the current leader when the match ends. A tie arms sudden death.`;
}

export function watchMetricFor(rule: SandboxGameRule, format: SandboxFormat): 'kills' | 'rounds' | 'pts' {
  if (format === 'br-points') return 'pts';
  if (rule.metric === 'kills') return 'kills';
  if (rule.metric === 'rounds') return 'rounds';
  return 'pts';
}

export function watchMetricLabelFor(rule: SandboxGameRule, format: SandboxFormat): string {
  return format === 'br-points' ? 'PTS' : rule.metricLabel;
}

/* ------------------------------------------------------------------ */
/* Audit log store                                                     */
/* ------------------------------------------------------------------ */

export interface SandboxLogDraft {
  kind: SandboxLogKind;
  title: string;
  detail?: string;
}

export interface SandboxAuditEntry extends SandboxLogDraft {
  id: number;
  /** Wall-clock epoch milliseconds. */
  at: number;
  /** Synced sandbox clock in seconds when the entry was written. */
  clockSeconds: number;
}

export interface SandboxStoreState {
  runtime: SandboxRuntimeState;
  /** Newest first; capped at SANDBOX_LOG_LIMIT. */
  logs: SandboxAuditEntry[];
  nextLogId: number;
}

export function createSandboxStore(): SandboxStoreState {
  return { runtime: createInitialRuntime(), logs: [], nextLogId: 1 };
}

export function appendAuditDrafts(
  store: SandboxStoreState,
  drafts: SandboxLogDraft[],
  at: number,
): SandboxStoreState {
  if (drafts.length === 0) return store;
  const entries: SandboxAuditEntry[] = drafts.map((draft, index) => ({
    ...draft,
    id: store.nextLogId + index,
    at,
    clockSeconds: store.runtime.elapsedSeconds,
  }));
  // Drafts arrive in chronological order; the log shows newest first.
  const newestFirst = [...entries].reverse();
  return {
    ...store,
    logs: [...newestFirst, ...store.logs].slice(0, SANDBOX_LOG_LIMIT),
    nextLogId: store.nextLogId + entries.length,
  };
}

export interface SandboxTransition {
  state: SandboxRuntimeState;
  logs: SandboxLogDraft[];
}

export function applyTransitionToStore(
  store: SandboxStoreState,
  transition: SandboxTransition,
  at: number,
): SandboxStoreState {
  if (transition.state === store.runtime && transition.logs.length === 0) return store;
  return appendAuditDrafts({ ...store, runtime: transition.state }, transition.logs, at);
}

/* ------------------------------------------------------------------ */
/* State transitions                                                   */
/* ------------------------------------------------------------------ */

function noop(state: SandboxRuntimeState): SandboxTransition {
  return { state, logs: [] };
}

function clonePlayers(
  players: SandboxRuntimeState['players'],
): SandboxRuntimeState['players'] {
  return { player1: { ...players.player1 }, player2: { ...players.player2 } };
}

function clampPlacement(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < 1 || rounded > PLACEMENT_MAX) return null;
  return rounded;
}

export function calcDraft(state: SandboxRuntimeState, ctx: SandboxContext): SandboxLogDraft {
  return {
    kind: 'calc',
    title: `Calculation tick · T+${state.elapsedSeconds}s`,
    detail: `${formulaLine('Player 1', ctx, state.players.player1)} | ${formulaLine('Player 2', ctx, state.players.player2)} · ${standingsText(state, ctx)}${state.suddenDeath ? ' · SUDDEN DEATH: next score wins' : ''}`,
  };
}

function payoutDraft(winner: WatchSlot, ctx: SandboxContext): SandboxLogDraft {
  const payout = sandboxPayout(ctx.wager, ctx.feePct, ctx.formatCard.teamSize);
  const teammateNote = payout.isTeam
    ? ` · ${money(payout.perTeammatePayout)} per teammate (winner side split)`
    : '';
  return {
    kind: 'payout',
    title: `Final prize split · ${slotLabel(winner)} wins`,
    detail: `Total Prize Pool ${money(payout.totalPot)} · ${payout.feePct}% Platform Fee Retained ${money(payout.feeAmount)} · Net Winner Prize ${money(payout.netWinnerPayout)}${teammateNote}. Sandbox only — no real funds move.`,
  };
}

/** Declare a winner and log the final prize split. */
function settleWinner(
  state: SandboxRuntimeState,
  winner: WatchSlot,
  ctx: SandboxContext,
): SandboxTransition {
  const next: SandboxRuntimeState = {
    ...state,
    winnerSlot: winner,
    suddenDeath: false,
  };
  return { state: next, logs: [payoutDraft(winner, ctx)] };
}

type Outcome =
  | { kind: 'none' }
  | { kind: 'tie'; reason: string }
  | { kind: 'winner'; slot: WatchSlot; cause: string };

function decideOutcome(
  state: SandboxRuntimeState,
  ctx: SandboxContext,
  options: { forceWin?: boolean } = {},
): Outcome {
  const s1 = scoreForSlot(state, ctx, 'player1');
  const s2 = scoreForSlot(state, ctx, 'player2');
  const leader = leaderOfScores(s1, s2);

  if (options.forceWin) {
    if (leader) return { kind: 'winner', slot: leader, cause: 'Trigger Win override' };
    return { kind: 'tie', reason: `Scores are tied ${s1}–${s2}.` };
  }

  if (state.suddenDeath) {
    if (leader) return { kind: 'winner', slot: leader, cause: 'sudden death' };
    return { kind: 'tie', reason: `Scores are still tied ${s1}–${s2}.` };
  }

  if (ctx.format === 'br-points') {
    const bothPlaced =
      state.players.player1.placement !== null && state.players.player2.placement !== null;
    if (!bothPlaced) return { kind: 'none' };
    if (leader) return { kind: 'winner', slot: leader, cause: 'final Battle Royale points' };
    return { kind: 'tie', reason: `Both placements are set and totals are tied ${s1}–${s2}.` };
  }

  const target = ctx.winCondition.target;
  if (target !== null && Math.max(s1, s2) >= target) {
    if (leader) return { kind: 'winner', slot: leader, cause: `${ctx.winCondition.label} reached` };
    return { kind: 'tie', reason: `Both sides are tied ${s1}–${s2} at the ${target}-point threshold.` };
  }
  return { kind: 'none' };
}

function tieDraft(state: SandboxRuntimeState, ctx: SandboxContext, reason: string): SandboxLogDraft {
  const s1 = scoreForSlot(state, ctx, 'player1');
  const s2 = scoreForSlot(state, ctx, 'player2');
  return {
    kind: 'system',
    title: `Tie ${s1}–${s2} · sudden death armed`,
    detail: `${reason} The next score decides the winner.`,
  };
}

function applyOutcome(
  next: SandboxRuntimeState,
  ctx: SandboxContext,
  logs: SandboxLogDraft[],
  outcome: Outcome,
): SandboxTransition {
  if (outcome.kind === 'tie') {
    const tied: SandboxRuntimeState = { ...next, suddenDeath: true };
    logs.push(tieDraft(tied, ctx, outcome.reason));
    return { state: tied, logs };
  }
  if (outcome.kind === 'winner') {
    const settled = settleWinner(next, outcome.slot, ctx);
    return { state: settled.state, logs: [...logs, ...settled.logs] };
  }
  return { state: next, logs };
}

/** Apply +1 of the game's primary unit to one player, then evaluate the win condition. */
export function incrementPrimary(
  state: SandboxRuntimeState,
  slot: WatchSlot,
  ctx: SandboxContext,
  source: SandboxEventSource = 'manual',
): SandboxTransition {
  if (eventsBlocked(state)) return noop(state);
  const players = clonePlayers(state.players);
  const player = players[slot];
  switch (ctx.game.metric) {
    case 'kills':
      player.kills += 1;
      break;
    case 'rounds':
      player.rounds += 1;
      break;
    case 'points':
    case 'score':
      player.points += 1;
      break;
  }
  const next: SandboxRuntimeState = { ...state, players };
  const count = primaryCount(player, ctx.game);
  const currentScore = playerScore(ctx.game, ctx.format, player);
  const sourceLabel = source === 'hud' ? 'Real HUD read (local AI reader)' : 'Manual trigger';
  const titlePrefix = source === 'hud' ? 'Real HUD' : 'Manual score';
  const logs: SandboxLogDraft[] = [
    {
      kind: 'score',
      title: `${titlePrefix} · +1 ${ctx.game.unit} ${slotShort(slot)}`,
      detail: `${sourceLabel}: ${slotLabel(slot)} ${ctx.game.unit} total is now ${count}. Current score: ${currentScore} ${currentScore === 1 ? 'pt' : 'pts'}.`,
    },
  ];
  const outcome = decideOutcome(next, ctx);
  logs.push(calcDraft(next, ctx));
  return applyOutcome(next, ctx, logs, outcome);
}

/** Apply Battle Royale placements to both players and settle the highest total. */
export function setPlacements(
  state: SandboxRuntimeState,
  p1Placement: number,
  p2Placement: number,
  ctx: SandboxContext,
  source: SandboxEventSource = 'manual',
): SandboxTransition {
  if (eventsBlocked(state)) return noop(state);
  if (ctx.format !== 'br-points' || !ctx.game.supportsBattleRoyale) return noop(state);
  const p1 = clampPlacement(p1Placement);
  const p2 = clampPlacement(p2Placement);
  if (p1 === null || p2 === null || p1 === p2) return noop(state);

  const players = clonePlayers(state.players);
  players.player1.placement = p1;
  players.player2.placement = p2;
  const next: SandboxRuntimeState = { ...state, players };
  const pts1 = placementPointsFor(ctx.game, p1);
  const pts2 = placementPointsFor(ctx.game, p2);
  const sourceLabel = source === 'hud' ? 'Real HUD read (local AI reader)' : 'Manual trigger';
  const titlePrefix = source === 'hud' ? 'Real HUD placement' : 'Manual placement';
  const scored1 = playerScore(ctx.game, ctx.format, next.players.player1);
  const scored2 = playerScore(ctx.game, ctx.format, next.players.player2);
  const ptsText = (value: number) => `${value} ${value === 1 ? 'pt' : 'pts'}`;
  const logs: SandboxLogDraft[] = [
    {
      kind: 'score',
      title: `${titlePrefix} · P1 ${ordinal(p1)} Place (+${ptsText(pts1)}) · P2 ${ordinal(p2)} Place (+${ptsText(pts2)})`,
      detail: `${sourceLabel}: placement points applied. P1 total ${ptsText(scored1)} · P2 total ${ptsText(scored2)}.`,
    },
  ];
  const outcome = decideOutcome(next, ctx);
  logs.push(calcDraft(next, ctx));
  return applyOutcome(next, ctx, logs, outcome);
}

/** Manual override: declare the current leader, or arm sudden death when tied. */
export function triggerWin(state: SandboxRuntimeState, ctx: SandboxContext): SandboxTransition {
  if (eventsBlocked(state)) return noop(state);
  const s1 = scoreForSlot(state, ctx, 'player1');
  const s2 = scoreForSlot(state, ctx, 'player2');
  const outcome = decideOutcome(state, ctx, { forceWin: true });
  if (outcome.kind === 'tie') {
    const tied: SandboxRuntimeState = { ...state, suddenDeath: true };
    return {
      state: tied,
      logs: [
        {
          kind: 'system',
          title: `Trigger Win · scores tied ${s1}–${s2} · sudden death armed`,
          detail: 'The next score decides the winner.',
        },
        calcDraft(tied, ctx),
      ],
    };
  }
  if (outcome.kind !== 'winner') return noop(state);
  const logs: SandboxLogDraft[] = [
    {
      kind: 'system',
      title: `Trigger Win · ${slotLabel(outcome.slot)} forced at ${s1}–${s2}`,
      detail: 'Manual override. Settling the current leader.',
    },
    calcDraft(state, ctx),
  ];
  return applyOutcome(state, ctx, logs, outcome);
}

/* ------------------------------------------------------------------ */
/* Real HUD read (BO6 Gun Game · local AI reader)                      */
/* ------------------------------------------------------------------ */

/** The free local reader is calibrated for this HUD; ONE laid-out read per VOD, replayed on the sandbox clock. */
export const REAL_HUD_GAME = 'Black Ops 6 Gun Game';
export const REAL_HUD_START_COMMAND =
  'cd ai-referee && .venv/bin/python -m uvicorn clip_review:app --host 127.0.0.1 --port 8000';
const REAL_HUD_MAX_STEPS = 45;

/** One real kill step: `t` is video seconds from the VOD start, `kills` is the POV HUD count at that time. */
export interface RealHudEvent {
  t: number;
  kills: number;
  confidence?: number;
  source?: string;
}

export interface RealHudFinal {
  kills: number;
  at: number;
  source: string;
  confidence?: number;
}

/** Normalized result of POST /clip-review/sandbox-scan for one Twitch VOD. */
export interface RealHudResult {
  videoId: string;
  title: string | null;
  durationSeconds: number | null;
  events: RealHudEvent[];
  final: RealHudFinal | null;
  finalKills: number | null;
  liveKills: number;
  reader: string;
  elapsedSeconds: number | null;
  warnings: string[];
}

export interface RealHudScanState {
  status: 'scanning' | 'done' | 'error';
  result: RealHudResult | null;
  error: string;
  startedAt: number | null;
  finishedAt: number | null;
}

/** Clean raw sandbox-scan JSON into the typed result the replay uses (drops junk rows, sorts by time). */
export function normalizeRealHudResult(videoId: string, raw: unknown): RealHudResult {
  const data = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const events: RealHudEvent[] = [];
  for (const item of Array.isArray(data.events) ? data.events : []) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const t = Number(row.t);
    const kills = Number(row.kills);
    if (!Number.isFinite(t) || !Number.isFinite(kills) || kills <= 0) continue;
    events.push({
      t: Math.max(0, t),
      kills: Math.max(1, Math.round(kills)),
      confidence: typeof row.confidence === 'number' && Number.isFinite(row.confidence) ? row.confidence : undefined,
      source: typeof row.source === 'string' ? row.source : undefined,
    });
  }
  events.sort((a, b) => a.t - b.t || a.kills - b.kills);
  const finalRaw = data.final && typeof data.final === 'object' ? (data.final as Record<string, unknown>) : null;
  const finalKillsNumber = Number(finalRaw?.kills);
  const final: RealHudFinal | null =
    finalRaw && Number.isFinite(finalKillsNumber) && finalKillsNumber > 0
      ? {
          kills: Math.round(finalKillsNumber),
          at: Number.isFinite(Number(finalRaw.at)) ? Number(finalRaw.at) : 0,
          source: typeof finalRaw.source === 'string' ? finalRaw.source : 'end_screen',
          confidence:
            typeof finalRaw.confidence === 'number' && Number.isFinite(finalRaw.confidence)
              ? finalRaw.confidence
              : undefined,
        }
      : null;
  const finalKillsRaw = Number(finalRaw?.kills ?? data.final_kills);
  const finalKills = Number.isFinite(finalKillsRaw) && finalKillsRaw > 0 ? Math.round(finalKillsRaw) : final?.kills ?? null;
  const duration = Number(data.duration_seconds);
  const elapsed = Number(data.elapsed_seconds);
  return {
    videoId,
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : null,
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
    events,
    final,
    finalKills,
    liveKills: Math.max(0, Math.round(Number(data.live_kills) || 0)),
    reader: typeof data.reader === 'string' && data.reader ? data.reader : 'local-ocr',
    elapsedSeconds: Number.isFinite(elapsed) ? elapsed : null,
    warnings: Array.isArray(data.warnings) ? data.warnings.filter((item): item is string => typeof item === 'string') : [],
  };
}

/** True kill count shown in the VOD HUD at `videoSeconds` (events use video time from the VOD start). */
export function realHudKillsAt(result: RealHudResult | null | undefined, videoSeconds: number): number {
  if (!result) return 0;
  let kills = 0;
  for (const event of result.events) {
    if (event.t <= videoSeconds + 0.001 && event.kills > kills) kills = event.kills;
  }
  return kills;
}

/** Next real kill after `videoSeconds`, or null when the real timeline has no later step. */
export function realHudNextKill(
  result: RealHudResult | null | undefined,
  videoSeconds: number,
): { at: number; kills: number } | null {
  if (!result) return null;
  const next = result.events.find((event) => event.t > videoSeconds + 0.001);
  return next ? { at: next.t, kills: next.kills } : null;
}

/**
 * Replay real HUD kills on the scoreboard: add the game's primary unit to `slot` until it matches
 * `targetKills` (the count shown in that player's VOD at the current sandbox clock). Each added
 * unit goes through incrementPrimary, so the win condition / Winner Banner logic stays the same.
 */
export function applyRealHudKills(
  state: SandboxRuntimeState,
  ctx: SandboxContext,
  slot: WatchSlot,
  targetKills: number,
): SandboxTransition {
  if (eventsBlocked(state)) return noop(state);
  const goal = Math.max(0, Math.min(REAL_HUD_MAX_STEPS, Math.trunc(targetKills)));
  let working = state;
  const logs: SandboxLogDraft[] = [];
  let applied = 0;
  while (primaryCount(working.players[slot], ctx.game) < goal) {
    if (eventsBlocked(working)) break;
    const step = incrementPrimary(working, slot, ctx, 'hud');
    if (step.state === working) break;
    working = step.state;
    // One score line per real kill; the per-kill calc lines are merged into one calc line below.
    logs.push(...step.logs.filter((draft) => draft.kind !== 'calc'));
    applied += 1;
  }
  if (applied === 0) return noop(state);
  logs.push(calcDraft(working, ctx));
  return { state: working, logs };
}

/* ------------------------------------------------------------------ */
/* Endpoint payload                                                    */
/* ------------------------------------------------------------------ */

function realHudLanePayload(result: RealHudResult | null, videoSeconds: number): Record<string, unknown> | null {
  if (!result) return null;
  return {
    video_id: result.videoId,
    reader: result.reader,
    kills_at_timestamp: realHudKillsAt(result, videoSeconds),
    final_kills: result.finalKills,
    final_source: result.final?.source ?? null,
    kill_steps: result.events.length,
  };
}

export function buildStreamSandboxPayload(args: {
  ctx: SandboxContext;
  runtime: SandboxRuntimeState;
  gamertag1: string;
  gamertag2: string;
  source1: TwitchSource | null;
  source2: TwitchSource | null;
  embedUrl1: string | null;
  embedUrl2: string | null;
  sentAt: string;
  mode?: SandboxMode;
  /** Real HUD read results per lane (Real HUD Read mode only). */
  realHud?: { player1: RealHudResult | null; player2: RealHudResult | null };
}): Record<string, unknown> {
  const { ctx, runtime, source1, source2 } = args;
  const payout = sandboxPayout(ctx.wager, ctx.feePct, ctx.formatCard.teamSize);
  const s1 = scoreForSlot(runtime, ctx, 'player1');
  const s2 = scoreForSlot(runtime, ctx, 'player2');
  const tags: Record<WatchSlot, string> = { player1: args.gamertag1, player2: args.gamertag2 };
  const sources: Record<WatchSlot, TwitchSource | null> = { player1: source1, player2: source2 };
  const embedUrls: Record<WatchSlot, string | null> = { player1: args.embedUrl1, player2: args.embedUrl2 };

  const streamEntry = (slot: WatchSlot) => {
    const source = sources[slot];
    const player = runtime.players[slot];
    return {
      player: slot,
      slot: slotShort(slot),
      gamertag: tags[slot].trim() || null,
      twitch_url: source?.url ?? null,
      embed_url: embedUrls[slot],
      embed_param: source ? twitchSourceEmbedParam(source) : null,
      source_type: source?.kind ?? 'none',
      source_label: source ? twitchSourceLabel(source) : 'NO SOURCE',
      source_id:
        source === null
          ? null
          : source.kind === 'live'
            ? source.channel
            : source.kind === 'vod'
              ? source.videoId
              : source.slug,
      timestamp_seconds: runtime.elapsedSeconds + twitchSourceStartSeconds(source),
      score: playerScore(ctx.game, ctx.format, player),
      stats: {
        kills: player.kills,
        rounds: player.rounds,
        points: player.points,
        placement: player.placement,
      },
    };
  };

  return {
    event: 'sandbox.stream_frame_probe',
    sandbox: true,
    no_real_funds: true,
    sent_at: args.sentAt,
    game: { id: ctx.game.id, name: ctx.game.name, metric: ctx.game.metric },
    format: ctx.formatCard.name,
    format_id: ctx.formatCard.id,
    format_badge: ctx.formatCard.badge || null,
    format_rules: ctx.formatCard.rulePills,
    format_team_size: ctx.formatCard.teamSize,
    format_scoring_type: ctx.formatCard.scoreType,
    format_source: 'h2h_format_builder',
    scoring_mode: ctx.format === 'br-points' ? 'battle-royale-points' : ctx.formatCard.scoreType,
    placement_mode: ctx.format === 'br-points',
    win_condition: {
      id: ctx.winCondition.id,
      label: ctx.winCondition.label,
      target: ctx.winCondition.target,
      rule_pill: ctx.winCondition.pill,
      source: ctx.winCondition.source,
    },
    sandbox_clock_seconds: runtime.elapsedSeconds,
    timestamp_seconds:
      runtime.elapsedSeconds +
      Math.max(twitchSourceStartSeconds(source1), twitchSourceStartSeconds(source2)),
    active_streams: [streamEntry('player1'), streamEntry('player2')],
    scoreboard: {
      player1: {
        score: s1,
        gamertag: args.gamertag1.trim() || null,
        stats: { ...runtime.players.player1 },
      },
      player2: {
        score: s2,
        gamertag: args.gamertag2.trim() || null,
        stats: { ...runtime.players.player2 },
      },
      leader: leaderOfScores(s1, s2),
      winner: runtime.winnerSlot,
      status: runtime.winnerSlot ? 'final' : 'live',
      sudden_death: runtime.suddenDeath,
      elapsed_seconds: runtime.elapsedSeconds,
    },
    sandbox_mode: args.mode ?? 'embed',
    real_hud:
      args.mode === 'real'
        ? {
            reader: 'local-ocr',
            game: REAL_HUD_GAME,
            replay: 'real POV kills from the video HUD, applied on the sandbox clock',
            player1: realHudLanePayload(args.realHud?.player1 ?? null, runtime.elapsedSeconds + twitchSourceStartSeconds(source1)),
            player2: realHudLanePayload(args.realHud?.player2 ?? null, runtime.elapsedSeconds + twitchSourceStartSeconds(source2)),
          }
        : null,
    rules: {
      kill_points: ctx.game.killPoints,
      placement_points: ctx.game.placementPoints,
      placement_summary: ctx.game.placementSummary,
      format_rules: ctx.formatCard.rulePills,
      scoring_summary: rulesetSummary(ctx),
    },
    wager: {
      per_player: payout.wagerPerPlayer,
      players_per_side: payout.playersPerSide,
      side_stake: payout.sideStake,
      platform_fee_pct: payout.feePct,
      total_pot: payout.totalPot,
      platform_fee_retained: payout.feeAmount,
      net_winner_payout: payout.netWinnerPayout,
      per_teammate_payout: payout.isTeam ? payout.perTeammatePayout : null,
    },
  };
}
