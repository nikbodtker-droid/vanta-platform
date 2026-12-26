import type { BracketMode, BracketTournamentTemplate, TournamentFormat } from '../types';

/** Battle Royale titles that can run 1v1 and 2v2 Kill-Race brackets. */
export const BR_GAME_IDS = ['warzone', 'fortnite', 'bf6'] as const;

/** Sports titles and private-match shooters (1v1 Win-and-Advance only). */
export const WIN_ADVANCE_GAME_IDS = [
  'madden27',
  'cfb27',
  'nba2k27',
  'fc27',
  'nhl27',
  'mlb26',
  'mlb25',
  'pga2k25',
  'ufc6',
  'bo7',
  'mw4',
  'bo6',
  'cod-legacy',
] as const;

export const MIN_BRACKET_CAPACITY = 2;
export const MAX_BRACKET_CAPACITY = 10000;
export const BRACKET_MODES: BracketMode[] = ['1v1', '2v2'];
export const TOURNAMENT_FORMAT: TournamentFormat = 'Single Elimination';

export const MAX_PAID_PLACES = 10;

/** Default prize percentages for 1–10 paid places (each row sums to 100). */
export const PAYOUT_SPLIT_PRESETS: Record<number, number[]> = {
  1: [100],
  2: [60, 40],
  3: [50, 30, 20],
  4: [45, 27, 18, 10],
  5: [40, 25, 15, 12, 8],
  6: [35, 22, 15, 11, 9, 8],
  7: [32, 20, 14, 10, 9, 8, 7],
  8: [30, 18, 13, 10, 9, 8, 7, 5],
  9: [30, 18, 13, 10, 8, 7, 6, 5, 3],
  10: [30, 20, 12, 10, 8, 7, 5, 4, 2, 2],
};

/** Default bracket prize split for 3 paid places (1st, 2nd, 3rd). */
export const DEFAULT_BRACKET_PAYOUT_SPLIT = [...PAYOUT_SPLIT_PRESETS[3]];

/** Default split for a chosen number of paid places (clamped to 1–10). */
export function defaultPayoutSplit(count: number): number[] {
  const places = Math.min(MAX_PAID_PLACES, Math.max(1, Math.round(Number(count) || 1)));
  return [...(PAYOUT_SPLIT_PRESETS[places] ?? PAYOUT_SPLIT_PRESETS[3])];
}

/** Change the number of paid places. A new count loads a clean default split that sums to 100%. */
export function resizePayoutSplit(current: number[], count: number): number[] {
  const nextCount = Math.min(MAX_PAID_PLACES, Math.max(1, Math.round(Number(count) || 1)));
  if (Array.isArray(current) && current.length === nextCount) return [...current];
  return defaultPayoutSplit(nextCount);
}

/** True only for the three Battle Royale titles (Warzone, Fortnite, Battlefield 6). */
export function isBattleRoyaleGame(gameId: string): boolean {
  return (BR_GAME_IDS as readonly string[]).includes(gameId);
}

/** True only for the ten Sports & 1v1 Gunfight titles. */
export function isWinAdvanceGame(gameId: string): boolean {
  return (WIN_ADVANCE_GAME_IDS as readonly string[]).includes(gameId);
}

/** 1v1 Solo Bracket or 2v2 Duo Team Bracket. Sports and Gunfight titles stay 1v1. */
export function bracketModeForGame(gameId: string, requested?: BracketMode | string | null): BracketMode {
  return isBattleRoyaleGame(gameId) && requested === '2v2' ? '2v2' : '1v1';
}

export function bracketModeLabel(mode: BracketMode | undefined): string {
  return mode === '2v2' ? '2v2 Duo Team Bracket' : '1v1 Solo Bracket';
}

export function bracketModeShort(mode: BracketMode | undefined): string {
  return mode === '2v2' ? '2v2 Duo' : '1v1 Solo';
}

/** Short badge for tournament lobby cards. */
export function bracketEventBadge(gameId: string, mode: BracketMode | undefined): string {
  if (isBattleRoyaleGame(gameId)) {
    return mode === '2v2' ? 'Win & Move On · 2v2 Kill Race' : 'Win & Move On · 1v1 Kill Race';
  }
  return 'Win & Move On · Single Elimination';
}

/** Any whole-number team capacity from 2 to 10,000 is allowed. */
export function isBracketCapacity(value: number): boolean {
  return Number.isInteger(value) && value >= MIN_BRACKET_CAPACITY && value <= MAX_BRACKET_CAPACITY;
}

/** Bracket slots needed for the teams that actually registered (next power of two, minimum 2). */
export function bracketFieldSize(entrants: number): number {
  if (entrants <= 2) return 2;
  let size = 2;
  while (size < entrants) size *= 2;
  return size;
}

/** Label shown on each bracket match card. */
export function bracketMatchLabel(gameId: string, mode: BracketMode | undefined): string {
  if (isBattleRoyaleGame(gameId)) return mode === '2v2' ? '2v2 Kill Race' : '1v1 Kill Race';
  return '1v1 Single Match';
}

/** Rule lines for a Win-and-Advance Single-Elimination bracket event. */
export function bracketRuleLines(gamertagLabel: string, gameId: string, mode: BracketMode | undefined): string[] {
  if (isBattleRoyaleGame(gameId) && mode === '2v2') {
    return [
      "Win & Move On bracket: 2v2 Duo Team Kill-Race. Both duos party up in the same Quads (No fill) lobby, play one match, and report Your Team's Combined Kills vs. Opposing Team's Combined Kills. Either teammate can submit or confirm the team score. Higher combined team kills wins and advances immediately into the next round slot.",
      `Linked gamertag requirement: players must link their ${gamertagLabel} before registering.`,
    ];
  }
  if (isBattleRoyaleGame(gameId)) {
    return [
      'Win & Move On bracket: 1v1 Solo Kill-Race. Both players party up in the same lobby (No fill), play one match, and report Your Kills vs. Opponent Kills. Higher total kills wins and advances immediately into the next round slot.',
      `Linked gamertag requirement: players must link their ${gamertagLabel} before registering.`,
    ];
  }
  return [
    'Win & Move On bracket: direct 1v1 match each round. Whoever wins advances immediately into the next round slot (Round 1 → Quarterfinals → Semifinals → Grand Finals) with no waiting for slower matches on the other side of the bracket.',
    `Linked gamertag requirement: players must link their ${gamertagLabel} before registering.`,
  ];
}

export function bracketTagline(gameName: string, division: string, gameId: string, mode: BracketMode | undefined): string {
  if (isBattleRoyaleGame(gameId)) {
    return `${gameName} · ${mode === '2v2' ? '2v2 Duo Kill-Race Bracket' : '1v1 Solo Kill-Race Bracket'} · ${division}`;
  }
  return `${gameName} · Win-and-Advance Single-Elimination Bracket · ${division}`;
}

export function bracketDescription(
  title: string,
  capacity: number,
  gameName: string,
  gameId: string,
  mode: BracketMode | undefined,
  gamertagLabel: string,
): string {
  if (isBattleRoyaleGame(gameId)) {
    const formatCopy =
      mode === '2v2'
        ? "2v2 Duo Team Kill-Race — both duos party up in the same Quads (No fill) lobby, play one match, and report combined team kills. Either teammate can submit or confirm the score."
        : '1v1 Solo Kill-Race — both players party up in the same lobby (No fill), play one match, and report kills. Higher kills wins.';
    return `${title} — a Win-and-Advance Single-Elimination bracket on ${gameName} (max ${capacity} teams). ${formatCopy} The bracket starts with every registered team when the scheduled date and time arrives (minimum 2 teams; fewer than 2 auto-cancels and refunds any paid entry); the full capacity is not required. The winner advances immediately with zero wait. Linked ${gamertagLabel} required.`;
  }
  return `${title} — a Win-and-Advance Single-Elimination bracket on ${gameName} (max ${capacity} players). Play one direct 1v1 match per round and advance immediately. The bracket starts with every registered player when the scheduled date and time arrives (minimum 2 players; fewer than 2 auto-cancels and refunds any paid entry); the full capacity is not required. Linked ${gamertagLabel} required.`;
}

export function bracketTemplateSummary(
  template: Pick<BracketTournamentTemplate, 'gameId' | 'bracketMode' | 'bracketSize' | 'formatCard'>,
): string {
  return `${bracketModeLabel(template.bracketMode)} · max ${template.bracketSize} ${template.bracketMode === '2v2' ? 'Teams' : 'Players'} · ${template.formatCard}`;
}
