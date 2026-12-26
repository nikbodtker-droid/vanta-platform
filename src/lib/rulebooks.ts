import type {
  AppDatabase,
  GameRulebook,
  RulebookQuickKey,
  RulebookSection,
  RulebookTemplate,
} from '../types';
import { GAME_CATALOG } from '../data/gameCatalog';
import { uid } from './format';

/* ------------------------------------------------------------------ */
/* Master Game Rulebook catalog, templates & live resolution           */
/* ------------------------------------------------------------------ */

/** Canonical rule-section titles the Owner can add to any rulebook. */
export const RULEBOOK_SECTION_PRESETS: string[] = [
  'Game Settings',
  'How To Play',
  'Kills While Downed',
  'Tiebreaker',
  'Lag / Settings',
  'Kill Stealing',
  'Interference & Obstruction',
  'Purposeful Death/Loss',
  'Dispute & Proof Rules',
  'Disconnections',
];

export interface RulebookQuickPill {
  key: RulebookQuickKey;
  label: string;
  patterns: RegExp[];
}

/** Quick-jump pills shown inside every live Game Rules panel. */
export const RULEBOOK_QUICK_PILLS: RulebookQuickPill[] = [
  { key: 'how_to_play', label: 'How To Play', patterns: [/how[\s-]*to[\s-]*play/i, /overview/i, /gameplay/i, /^how\b/i] },
  { key: 'tiebreaker', label: 'Tiebreaker', patterns: [/tie[\s-]*break/i] },
  { key: 'interference', label: 'Interference', patterns: [/interfer/i, /obstruct/i] },
  { key: 'disconnections', label: 'Disconnections', patterns: [/disconnect/i, /connection/i] },
];

/** Infer a quick-pill key from a section title (preloaded rows have no stored key). */
export function inferRulebookSectionKey(title: string): RulebookQuickKey | undefined {
  const match = RULEBOOK_QUICK_PILLS.find((pill) =>
    pill.patterns.some((pattern) => pattern.test(title)),
  );
  return match?.key;
}

/** Stored key first, title inference for rulebooks saved before keys existed. */
export function sectionQuickKey(section: Pick<RulebookSection, 'title' | 'key'>): RulebookQuickKey | undefined {
  return section.key ?? inferRulebookSectionKey(section.title);
}

const WARZONE_RULEBOOK_SECTIONS: RulebookSection[] = [
  {
    id: 'wz_game_settings',
    title: 'Game Settings',
    content:
      'Unless otherwise specified, the following settings must be used for Call of Duty: Warzone (including Hajin Conflict & Resurgence).',
  },
  {
    id: 'wz_how_to_play',
    title: 'How To Play',
    content: [
      '- Matches are played in a **Public Lobby Only**. Private lobbies and custom games are not allowed.',
      '- **1v1 Kill Race (Uncapped):** both players enter the same public lobby and play one match. **Uncapped Kills** — there is no kill limit. The player with the most kills at the end of the game wins.',
      '- **2v2 Same-Squad Kill Race (Uncapped):** both duos queue together in Quads and stay in the same squad. Combined team kills decide the winner.',
      '- **2v2 Kill + Placement Points Race:** both duos queue together in Quads and stay in the same squad. Combined kills plus placement points decide the winner.',
    ].join('\n'),
  },
  {
    id: 'wz_purposeful_death',
    title: 'Purposeful Death / Loss',
    content:
      'Players are allowed to kill themselves and/or purposefully lose a fight in order to secure their win if they are ahead in a game while the opponent is dead and waiting to be brought back via Resurgence.',
  },
  {
    id: 'wz_interference',
    title: 'Interference & Obstruction',
    content:
      'You are not allowed to intentionally interfere with your opponent\'s attempts to move around the map or secure kills. Additionally, **spamming location pings while dead to distract your opponent is not allowed and will result in a forfeit.**',
  },
  {
    id: 'wz_kills_while_downed',
    title: 'Kills While Downed',
    content: 'All kills count.',
  },
  {
    id: 'wz_kill_stealing',
    title: 'Kill Stealing',
    content:
      'Kill-stealing is not against the rules. You and your opponent may work together to secure kills. "Stealing" kills is allowed and is part of the competitive nature of the match.',
  },
  {
    id: 'wz_tiebreaker',
    title: 'Tiebreaker',
    content:
      'The player or duo with **more damage** wins. If the kills are tied at the end of the game, submit the tied score. The system then asks both players to submit their damage. The higher damage wins the match.',
  },
  {
    id: 'wz_lag_settings',
    title: 'Lag / Settings',
    content:
      'After getting on the plane, any complaints about lag or pre-game settings will not be taken into consideration. No exceptions.',
  },
  {
    id: 'wz_disconnections',
    title: 'Disconnections',
    content:
      'If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match.',
  },
];

const FORTNITE_RULEBOOK_SECTIONS: RulebookSection[] = [
  {
    id: 'fn_overview',
    title: 'Overview',
    content: [
      '- Matches are played in **Public Lobbies Only**. Custom matchmaking keys are prohibited.',
      '- Both players (or every player on both duos) must have a **minimum of 250 account matches**. **No Mobile/Switch** players.',
      '- **2v2 Public Squads Kill Race (Uncapped):** both duos enter the same Public Squads lobby. Combined team kills win.',
      '- **1v1 Reload Kill Race (Bo1 or Bo3)** and **1v1 Zero Build Kill Race (Bo1 or Bo3):** both players enter the same public lobby and play a Best of 1 or Best of 3 series. The player with the most kills wins.',
      '- **Twitch Stream Required** for every match.',
    ].join('\n'),
  },
  {
    id: 'fn_kills_while_downed',
    title: 'Kills While Downed',
    content:
      'Any kills scored while you’re downed count towards your final score. Kills scored after you die do not count towards your final score (e.g., from traps, or someone that you knocked down bleeding out).',
  },
  {
    id: 'fn_tiebreaker',
    title: 'Tiebreaker',
    content:
      'If both sides finish the game with the same amount of kills, submit the tied score. The system then asks both players to submit their damage. The higher damage wins the match.',
  },
  {
    id: 'fn_lag_settings',
    title: 'Lag / Settings',
    content:
      'After getting on the Battle Bus, any complaints on lag or pre-game settings will not be taken into consideration. No exceptions.',
  },
  {
    id: 'fn_kill_stealing',
    title: 'Kill Stealing',
    content:
      'Kill-stealing is not against the rules. You and your opponent may work together to secure kills. "Stealing" kills is allowed and is part of the competitive nature of the match.',
  },
  {
    id: 'fn_interference',
    title: 'Interference & Obstruction',
    content: [
      'In general, you are not allowed to intentionally interfere with your opponent\'s attempts to move around the map or secure kills. However, interference calls are made strictly at the discretion of our admins.',
      '',
      '**Not Allowed (Prohibited):**',
      '- Breaking or purposely weakening any structure that your opponent has built or non-built structures or cover by any means that is actively being used by your opponent.',
      '- Causing your opponent to miss shots.',
      '- Building in front of or around your opponent (intentionally preventing movement).',
      '',
      '**Allowed:**',
      '- Attracting other opponents by firing guns around your teammate (opponent).',
      '- Boxing yourself in around a loot crate or chest.',
      '- Following your teammate (opponent).',
      '- Shooting down your own structure and launch pad (if you built them).',
      '',
      '*Disclaimer:* Please note that this list is not all-inclusive. There are other possible means of interference. We do our very best to maintain a fair and consistent experience but, as mentioned, all interference calls are strictly at the discretion of our admins.',
    ].join('\n'),
  },
  {
    id: 'fn_reporting_interference',
    title: 'Reporting Interference & Proof',
    content:
      'If you lose the game and feel your opponent interfered with your gameplay in any prohibited way, dispute the match by submitting a winning score, explaining in the dispute what happened, and providing video evidence of it happening. **We must have clear proof to warrant a forfeit.**',
  },
  {
    id: 'fn_disconnections',
    title: 'Disconnections',
    content:
      'If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match.',
  },
];

/** True for Master Game Catalog sports titles (NBA 2K, MLB The Show, Madden, EA FC, NHL, PGA, UFC). */
export function isSportsGame(gameId: string): boolean {
  return GAME_CATALOG.some((game) => game.id === gameId && game.category === 'sports');
}

/**
 * Preloaded rulebook for every sports title: sports games can end a game in a
 * tie, so the match is never settled on a tie. The tied score is reported, the
 * system records it and both players redo the match, then submit the new score.
 */
const SPORTS_RULEBOOK_SECTIONS: RulebookSection[] = [
  {
    id: 'sports_game_settings',
    title: 'Game Settings',
    content:
      'Unless otherwise specified, the following settings must be used for **{{game}} · {{format}}**. Follow every format rule pill shown in the Match Room and lobby.',
  },
  {
    id: 'sports_how_to_play',
    title: 'How To Play',
    content: [
      '- You and your opponent play one game in the agreed mode and on the agreed platform. The player with the highest final score when the game ends wins.',
      '- Set up the lobby or match, invite your opponent and start only when both players are ready. Keep the final score screen or clip for disputes.',
    ].join('\n'),
  },
  {
    id: 'sports_tiebreaker',
    title: 'Tiebreaker',
    content: [
      '**Games cannot end in a tie — someone has to win.**',
      'If the game ends in a tie, submit the tied score correctly. The system records the tie and lets both players redo the match.',
      'Play the match again. Once the redo is done, submit the new scores. The player with the higher final score in the redo wins the match.',
    ].join('\n\n'),
  },
  {
    id: 'sports_interference',
    title: 'Interference & Obstruction',
    content:
      'Do not intentionally interfere with your opponent or disrupt the match. Do not use glitches, exploits, pause abuse or outside help. Interference calls are made at the discretion of our admins.',
  },
  {
    id: 'sports_disconnections',
    title: 'Quitting & Disconnections',
    content:
      'If a player quits or disconnects before the game ends, the game must be replayed. Do not submit a score for an unfinished game.',
  },
  {
    id: 'sports_disputes',
    title: 'Dispute & Proof Rules',
    content:
      'If you believe your opponent broke a rule, submit your score and open a dispute immediately with a clear explanation and video proof. Staff review every dispute within 24 hours. False reports can trigger the false-report penalty ladder.',
  },
];

/**
 * Master Default Rulebook Template. Applies to any game or format that does
 * not have its own published rulebook. Tokens {{game}}, {{format}} and
 * {{tiebreaker}} are resolved live in the Game Rules panel.
 */
const MASTER_DEFAULT_TEMPLATE_SECTIONS: RulebookSection[] = [
  {
    id: 'tpl_game_settings',
    title: 'Game Settings',
    content:
      'Unless otherwise specified, the following settings must be used for **{{game}} · {{format}}**. Follow every format rule pill shown in the Match Room and lobby.',
  },
  {
    id: 'tpl_how_to_play',
    title: 'How To Play',
    content: [
      '- You and your opponent will join the same game and compete to score the most kills or the highest score. The player with the highest final score at the end of the game wins.',
      '- Set the lobby to the agreed mode and platform, party up with your opponent, and start only when both players are ready.',
    ].join('\n'),
  },
  {
    id: 'tpl_kills_while_downed',
    title: 'Kills While Downed',
    content:
      'Kills scored while you are downed count towards your final score. Kills scored after you are eliminated do not count.',
  },
  {
    id: 'tpl_tiebreaker',
    title: 'Tiebreaker',
    content:
      'If both players finish with the same score, the match is tied. When the official tiebreaker is **Highest Damage**, submit the tied score: the system then asks both players to submit their damage, and the higher damage wins the match. For any other tiebreaker (**{{tiebreaker}}**), apply the tiebreaker and report the resolved final score.',
  },
  {
    id: 'tpl_lag_settings',
    title: 'Lag / Settings',
    content:
      'Once the game has started, complaints about lag or pre-game lobby settings will not be taken into consideration. No exceptions.',
  },
  {
    id: 'tpl_kill_stealing',
    title: 'Kill Stealing',
    content:
      'Kill-stealing is not against the rules. You and your opponent may work together to secure kills. "Stealing" kills is allowed and is part of the competitive nature of the match.',
  },
  {
    id: 'tpl_interference',
    title: 'Interference & Obstruction',
    content:
      'You are not allowed to intentionally interfere with your opponent\'s attempts to move around the map, play the objective or secure kills. Interference calls are made at the discretion of our admins.',
  },
  {
    id: 'tpl_purposeful_death',
    title: 'Purposeful Death/Loss',
    content:
      'Players may kill themselves or purposefully lose a fight to secure a win when the rules of the game mode allow it. Do not use a purposeful death to delay the match or avoid reporting a final score.',
  },
  {
    id: 'tpl_disputes',
    title: 'Dispute & Proof Rules',
    content:
      'If you believe your opponent broke a rule, report your score and open a dispute immediately with a clear explanation and video proof. Staff review every dispute within 24 hours. False reports can trigger the false-report penalty ladder.',
  },
  {
    id: 'tpl_disconnections',
    title: 'Disconnections',
    content:
      'If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to your score at the moment you disconnected. Your opponent can continue to play.',
  },
];

/** Fresh copy of the built-in starter template (used for template resets). */
export function defaultTemplateSections(): RulebookSection[] {
  return cloneRulebookSections(MASTER_DEFAULT_TEMPLATE_SECTIONS, true);
}

/** Old Master Default Template tiebreaker copy, replaced by the tied-score / submit-damage flow. */
const LEGACY_DEFAULT_TIEBREAKER_TEXT =
  'If both players finish with the same score, the official tiebreaker is **{{tiebreaker}}**. Apply the tiebreaker and report the resolved final score.';

/**
 * Refresh an untouched Master Default Rulebook Template (still on the old tiebreaker copy) to the
 * current default sections. Owner-edited copies stay exactly as published.
 */
export function refreshLegacyDefaultRulebookTemplate(
  template: RulebookTemplate,
  seeded: RulebookTemplate,
): RulebookTemplate {
  const tie = Array.isArray(template?.sections)
    ? template.sections.find((section) => section.title === 'Tiebreaker')
    : undefined;
  if (!tie || String(tie.content ?? '').trim() !== LEGACY_DEFAULT_TIEBREAKER_TEXT) return template;
  return {
    ...template,
    sections: cloneRulebookSections(seeded.sections),
    version: (template.version ?? 1) + 1,
    updatedAt: Date.now(),
  };
}

export function cloneRulebookSections(sections: RulebookSection[], freshIds = false): RulebookSection[] {
  return sections.map((section) => {
    const quickKey = sectionQuickKey(section);
    return {
      id: freshIds ? uid('rs') : section.id,
      title: section.title,
      content: section.content,
      ...(quickKey ? { key: quickKey } : {}),
    };
  });
}

export function rulebookScopeId(gameId: string, formatName?: string | null): string {
  return `${gameId}::${formatName ? formatName : 'all'}`;
}

export function seedMasterRulebooks(now = Date.now()): {
  rulebookTemplate: RulebookTemplate;
  gameRulebooks: GameRulebook[];
} {
  const rulebookTemplate: RulebookTemplate = {
    sections: cloneRulebookSections(MASTER_DEFAULT_TEMPLATE_SECTIONS),
    version: 1,
    updatedAt: now - 5 * 24 * 3600_000,
    updatedBy: 'Marcus Vale (Owner)',
  };
  const gameRulebooks: GameRulebook[] = [
    {
      id: rulebookScopeId('warzone'),
      gameId: 'warzone',
      formatName: null,
      sections: cloneRulebookSections(WARZONE_RULEBOOK_SECTIONS),
      version: 1,
      publishedAt: now - 3 * 24 * 3600_000,
      publishedBy: 'Marcus Vale (Owner)',
      source: 'preloaded',
    },
    {
      id: rulebookScopeId('fortnite'),
      gameId: 'fortnite',
      formatName: null,
      sections: cloneRulebookSections(FORTNITE_RULEBOOK_SECTIONS),
      version: 1,
      publishedAt: now - 3 * 24 * 3600_000,
      publishedBy: 'Marcus Vale (Owner)',
      source: 'preloaded',
    },
    // Sports titles: game-level rulebook with the no-tie / redo-the-match rule.
    ...GAME_CATALOG.filter((game) => game.category === 'sports').map(
      (game): GameRulebook => ({
        id: rulebookScopeId(game.id),
        gameId: game.id,
        formatName: null,
        sections: cloneRulebookSections(SPORTS_RULEBOOK_SECTIONS),
        version: 1,
        publishedAt: now - 2 * 24 * 3600_000,
        publishedBy: 'Marcus Vale (Owner)',
        source: 'preloaded',
      }),
    ),
  ];
  return { rulebookTemplate, gameRulebooks };
}

/** Default content when the Owner adds a canonical section to a rulebook. */
export function rulebookSectionDraft(title: string): RulebookSection {
  const preset = MASTER_DEFAULT_TEMPLATE_SECTIONS.find(
    (section) => section.title.toLowerCase() === title.toLowerCase(),
  );
  const quickKey = inferRulebookSectionKey(title);
  if (preset) {
    return {
      id: uid('rs'),
      title: preset.title,
      content: preset.content,
      ...(quickKey ? { key: quickKey } : {}),
    };
  }
  return {
    id: uid('rs'),
    title,
    content:
      title.toLowerCase() === 'overview'
        ? 'Enter the agreed game mode with your opponent and compete for the highest score. The player with the highest final score wins.'
        : 'Add the exact rule text for this section. Use "- " for bullet points, "  - " for sub-bullets, **bold** for emphasis and blank lines between paragraphs.',
    ...(quickKey ? { key: quickKey } : {}),
  };
}

export function validateRulebookSections(sections: RulebookSection[]): string | null {
  if (!Array.isArray(sections) || sections.length === 0) {
    return 'Add at least one rule section before publishing.';
  }
  if (sections.length > 30) {
    return 'Keep up to 30 rule sections per rulebook.';
  }
  const titles = new Set<string>();
  for (let i = 0; i < sections.length; i += 1) {
    const section = sections[i];
    const title = String(section.title ?? '').trim();
    const content = String(section.content ?? '').trim();
    if (!title) return `Section ${i + 1} needs a title.`;
    if (title.length > 80) return `Section ${i + 1} title must be 80 characters or fewer.`;
    if (!content) return `"${title}" needs rule text before publishing.`;
    if (content.length > 8000) return `"${title}" is too long (8,000 characters max).`;
    const key = title.toLowerCase();
    if (titles.has(key)) return `Duplicate section title: "${title}". Use one section per rule topic.`;
    titles.add(key);
  }
  return null;
}

/** Normalize ids/titles/content and ensure every section has a unique id. */
export function normalizeRulebookSections(sections: RulebookSection[]): RulebookSection[] {
  const seenIds = new Set<string>();
  return sections.map((section) => {
    let id = String(section.id ?? '').trim() || uid('rs');
    while (seenIds.has(id)) id = uid('rs');
    seenIds.add(id);
    const title = String(section.title ?? '').trim().replace(/\s+/g, ' ');
    const quickKey = sectionQuickKey({
      title,
      key: RULEBOOK_QUICK_PILLS.some((pill) => pill.key === section.key) ? section.key : undefined,
    });
    return {
      id,
      title,
      content: String(section.content ?? '').replace(/\r\n/g, '\n').trim(),
      ...(quickKey ? { key: quickKey } : {}),
    };
  });
}

export interface ResolvedRulebook {
  rulebook: GameRulebook;
  /** True when the game/format is showing the Master Default Rulebook Template. */
  isFallback: boolean;
}

/** Live rulebook resolution: format override → game master → Master Default Template. */
export function rulebookFor(
  db: Pick<AppDatabase, 'gameRulebooks' | 'rulebookTemplate'>,
  gameId: string,
  formatName?: string | null,
): ResolvedRulebook {
  const books = Array.isArray(db.gameRulebooks) ? db.gameRulebooks : [];
  const formatBook = formatName
    ? books.find((book) => book.id === rulebookScopeId(gameId, formatName) && book.sections.length > 0)
    : undefined;
  if (formatBook) return { rulebook: formatBook, isFallback: false };
  const gameBook = books.find(
    (book) => book.gameId === gameId && book.formatName === null && book.sections.length > 0,
  );
  if (gameBook) return { rulebook: gameBook, isFallback: false };
  const template = db.rulebookTemplate;
  const sections = template?.sections?.length ? template.sections : MASTER_DEFAULT_TEMPLATE_SECTIONS;
  return {
    isFallback: true,
    rulebook: {
      id: rulebookScopeId(gameId),
      gameId,
      formatName: null,
      sections,
      version: template?.version ?? 1,
      publishedAt: template?.updatedAt ?? null,
      publishedBy: template?.updatedBy ?? null,
      source: 'template',
    },
  };
}

/** Resolve {{game}}, {{format}} and {{tiebreaker}} tokens in rulebook copy. */
export function formatRulebookContent(
  content: string,
  tokens: { game: string; format: string; tiebreaker: string },
): string {
  return content
    .replace(/\{\{\s*game\s*\}\}/gi, tokens.game)
    .replace(/\{\{\s*format\s*\}\}/gi, tokens.format)
    .replace(/\{\{\s*tiebreaker\s*\}\}/gi, tokens.tiebreaker);
}

export function latestRulebookPublication(db: Pick<AppDatabase, 'gameRulebooks' | 'rulebookTemplate'>): number {
  const times = [
    ...(db.gameRulebooks ?? []).map((book) => book.publishedAt ?? 0),
    ...(db.rulebookTemplate?.updatedAt ? [db.rulebookTemplate.updatedAt] : []),
  ];
  return times.reduce((max, value) => Math.max(max, value), 0);
}
