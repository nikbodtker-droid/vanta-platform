import type { AccountKey, GameConfig, UserProfile } from '../types';
import { ACCOUNT_META } from '../data/games';

/**
 * Per-game linked gamertag requirements (mirrors the Owner Game Builder
 * gamertagType for each title). A player cannot view the open-challenge feed,
 * create a challenge or accept a match for a game until this ID is linked.
 */
export interface GamertagRequirement {
  key: AccountKey;
  label: string;
  placeholder: string;
}

export function gamertagRequirement(game: Pick<GameConfig, 'gamertagType'>): GamertagRequirement {
  const key = game.gamertagType;
  const meta = ACCOUNT_META[key];
  return {
    key,
    label: meta?.label ?? 'In-Game ID',
    placeholder: meta?.placeholder ?? 'Your in-game ID',
  };
}

/**
 * Composite game IDs (2K and MLB The Show) accept a linked PSN ID or Xbox
 * Gamertag. If the player already linked one of those platform names, reuse it
 * automatically so the same name does not need to be entered again.
 */
const PLATFORM_ID_FALLBACKS: Partial<Record<AccountKey, AccountKey[]>> = {
  '2k': ['psn', 'xbox'],
  mlb: ['psn', 'xbox'],
  // Sports & Combat Titles accept any PSN ID, Xbox Gamertag, EA ID or 2K ID linked on the profile.
  sports: ['ea', '2k', 'psn', 'xbox', 'mlb'],
  apex: ['ea'],
};

export interface LinkedGamertagSource {
  /** Account key that supplied the value (the specific key, or PSN / Xbox). */
  key: AccountKey;
  value: string;
  /** True when the value comes from a linked PSN ID or Xbox Gamertag. */
  fallback: boolean;
}

type LinkedAccountsInput = Pick<UserProfile, 'linkedAccounts'> | Partial<Record<AccountKey, string | null>> | null | undefined;

function linkedAccountsOf(input: LinkedAccountsInput): Partial<Record<AccountKey, string | null>> {
  if (!input) return {};
  if ('linkedAccounts' in input && input.linkedAccounts) return input.linkedAccounts;
  return input as Partial<Record<AccountKey, string | null>>;
}

function trimmedLinkedValue(
  input: LinkedAccountsInput,
  key: AccountKey,
): string | null {
  const value = linkedAccountsOf(input)[key];
  const clean = typeof value === 'string' ? value.trim() : '';
  return clean.length > 0 ? clean : null;
}

/** Resolve the effective linked ID for an account key, including PSN/Xbox reuse. */
export function linkedGamertagSource(
  profile: LinkedAccountsInput,
  key: AccountKey,
): LinkedGamertagSource | null {
  const candidates: AccountKey[] = [key, ...(PLATFORM_ID_FALLBACKS[key] ?? [])];
  for (const candidate of candidates) {
    const value = trimmedLinkedValue(profile, candidate);
    if (value) return { key: candidate, value, fallback: candidate !== key };
  }
  return null;
}

export interface EffectiveLinkedGamertag extends LinkedGamertagSource {
  label: string;
  game: string;
}

/** Every linked gamertag (including platform reuse) in catalog order. */
export function effectiveLinkedGamertags(input: LinkedAccountsInput): EffectiveLinkedGamertag[] {
  const result: EffectiveLinkedGamertag[] = [];
  for (const key of Object.keys(ACCOUNT_META) as AccountKey[]) {
    const resolved = linkedGamertagSource(input, key);
    if (!resolved) continue;
    const meta = ACCOUNT_META[key];
    result.push({
      ...resolved,
      label: meta?.label ?? 'In-Game ID',
      game: meta?.game ?? '',
    });
  }
  return result;
}

/** Trimmed linked ID for the game's required account key, or null when empty. */
export function linkedGamertag(
  profile: Pick<UserProfile, 'linkedAccounts'>,
  game: Pick<GameConfig, 'gamertagType'>,
): string | null {
  return linkedGamertagSource(profile, game.gamertagType)?.value ?? null;
}

export function hasLinkedGamertag(
  profile: Pick<UserProfile, 'linkedAccounts'>,
  game: Pick<GameConfig, 'gamertagType'>,
): boolean {
  return linkedGamertag(profile, game) !== null;
}

export function gamertagGateHeadline(game: Pick<GameConfig, 'name' | 'gamertagType'>): string {
  return `Link Your ${gamertagRequirement(game).label} to Unlock ${game.name} Matches`;
}

/** Shared message for UI toasts and blocked entry results. */
export function gamertagBlockedMessage(game: Pick<GameConfig, 'name' | 'gamertagType'>): string {
  const requirement = gamertagRequirement(game);
  return `Link your ${requirement.label} to unlock ${game.name} matches. You must link your in-game ID before viewing, creating, or accepting matches for this title.`;
}

/** Single source of truth for entry guards: returns the block message, or null when allowed. */
export function gamertagBlockReason(
  profile: Pick<UserProfile, 'linkedAccounts'>,
  game: Pick<GameConfig, 'name' | 'gamertagType'>,
): string | null {
  return hasLinkedGamertag(profile, game) ? null : gamertagBlockedMessage(game);
}

export function isValidGamertagInput(value: string): boolean {
  const clean = value.trim();
  return clean.length >= 2 && clean.length <= 40;
}
