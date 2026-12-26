// Generates the Master Game Catalog SQL artifacts from src/data/gameCatalog.ts:
//   - supabase/migrations/20261223000001_master_game_catalog.sql
//   - supabase/seed.sql (catalog, rulebooks and bracket-template sections)
//
// Usage:
//   node scripts/gen-catalog-sql.mjs          # write both files
//   node scripts/gen-catalog-sql.mjs --check  # fail if either file is stale
//
// Requires Node 22.6+ (native TypeScript type stripping for the catalog import).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_CATEGORIES,
  GAME_CATALOG,
  NON_AFFILIATION_DISCLAIMER,
  accountNoun,
} from '../src/data/gameCatalog.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MIGRATION_PATH = resolve(ROOT, 'supabase/migrations/20261223000001_master_game_catalog.sql');
const SEED_PATH = resolve(ROOT, 'supabase/seed.sql');
const CHECK = process.argv.includes('--check');

/* ------------------------------ helpers ------------------------------ */
const q = (v) => (v === null || v === undefined ? 'null' : `'${String(v).replace(/'/g, "''")}'`);
const arr = (items) => (items.length ? `array[${items.map(q).join(', ')}]::text[]` : `'{}'::text[]`);
const slugify = (value) =>
  value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'game';
const formatId = (game, format) => `${game.id}__${slugify(format.name)}`;
const categoryLabel = (id) => CATALOG_CATEGORIES.find((c) => c.id === id)?.name ?? 'Custom';

const ALL_IDS = GAME_CATALOG.map((g) => q(g.id)).join(', ');

// Kept in sync with ACCOUNT_META (src/data/games.ts) + legacy labels.
const ACCOUNT_KEYS = [
  'activision', 'epic', 'ea', 'psn', 'xbox', '2k', 'mlb', 'sports', 'ubisoft', 'ingame', 'embark',
  'marvel', 'battletag', 'apex', 'pubg', 'wbgames', 'capcom', 'tekken', 'brawlhalla', 'riot',
  'codmobile', 'pubgmobile', 'playertag', 'pool',
];
const GAMERTAG_LABELS = Array.from(
  new Set([
    // Legacy labels kept so existing rows remain valid and editable.
    'Activision ID', 'Epic Games', 'EA Account', 'PlayStation Network', 'Xbox Gamertag',
    'Epic Games Display Name', 'EA ID', '2K Account / PSN / Xbox Gamertag',
    'PSN / Xbox Gamertag / MLB The Show ID',
    ...ACCOUNT_KEYS.map((key) => accountNoun(key)),
  ]),
);

/* ------------------------------ validation ------------------------------ */
const errors = [];
if (GAME_CATALOG.length !== 39) errors.push(`expected 39 games, got ${GAME_CATALOG.length}`);
for (const g of GAME_CATALOG) {
  if (g.name.length > 48) errors.push(`game name > 48: ${g.name}`);
  for (const f of g.formats) {
    if (f.name.length < 3 || f.name.length > 40) errors.push(`format name length: ${f.name} (${f.name.length})`);
    if (f.badge.length > 24) errors.push(`badge > 24: ${f.badge} (${f.badge.length})`);
    if (f.rulePills.length > 8) errors.push(`pills > 8: ${g.id} ${f.name}`);
    for (const p of f.rulePills) if (p.length > 40) errors.push(`pill > 40: ${p} (${p.length})`);
    if (f.scoreType !== 'direct' && f.scoreType !== 'kill-race') errors.push(`bad score type: ${g.id} ${f.name}`);
  }
}
const formatIds = new Set();
for (const g of GAME_CATALOG) {
  for (const f of g.formats) {
    const id = formatId(g, f);
    if (formatIds.has(id)) errors.push(`duplicate format id: ${id}`);
    formatIds.add(id);
  }
}
if (errors.length) {
  console.error('CATALOG VALIDATION FAILED:\n' + errors.join('\n'));
  process.exit(1);
}

/* ------------------------------ games / formats ------------------------------ */

const gamesColumns = `(id, name, slug, genre, icon, accent, platforms, gamertag_label, twitch_category_id, is_active, queue_base, sort_order, restricted_teams, restricted_teams_enabled, category, risk_tier, disclaimer)`;

const gamesValues = GAME_CATALOG.map((g, index) => {
  const label = accountNoun(g.gamertagType);
  const disclaimer = g.riskTier === 2 ? NON_AFFILIATION_DISCLAIMER : '';
  return `  (${q(g.id)}, ${q(g.name)}, ${q(g.slug)}, ${q(g.genre)}, ${q(g.icon)}, ${q(g.accent)}, ${arr(g.platforms)}, ${q(label)}, ${g.twitchCategoryId ? q(g.twitchCategoryId) : 'null'}, true, ${g.queueBase}, ${index + 1}, ${arr(g.restrictedTeams)}, ${g.restrictedTeamsEnabled ? 'true' : 'false'}, ${q(categoryLabel(g.category))}, ${g.riskTier}, ${q(disclaimer)})`;
}).join(',\n');

const gamesUpsert = `insert into public.games_config
  ${gamesColumns}
values
${gamesValues}
on conflict (id) do update set
  name = excluded.name,
  slug = excluded.slug,
  genre = excluded.genre,
  icon = excluded.icon,
  accent = excluded.accent,
  platforms = excluded.platforms,
  gamertag_label = excluded.gamertag_label,
  twitch_category_id = excluded.twitch_category_id,
  is_active = excluded.is_active,
  queue_base = excluded.queue_base,
  sort_order = excluded.sort_order,
  restricted_teams = excluded.restricted_teams,
  restricted_teams_enabled = excluded.restricted_teams_enabled,
  category = excluded.category,
  risk_tier = excluded.risk_tier,
  disclaimer = excluded.disclaimer;`;

const formatColumns = `(id, game_id, name, badge, rule_pills, supports_restricted_teams, sort_order, team_size, score_type, description, tiebreaker, tiebreakers, entry_fee_tiers, match_timer_mins, confirm_timer_mins, dispute_window_mins, party_up_instructions, is_active)`;

const formatRows = [];
for (const g of GAME_CATALOG) {
  const noun = accountNoun(g.gamertagType);
  g.formats.forEach((f, index) => {
    const scoreType = f.scoreType === 'direct' ? 'direct' : 'kill_race';
    const partyUp = `Set up the lobby with: ${f.rulePills.join(' · ')}. Add your opponent using their ${noun}, confirm both players are in the match, and keep the final score screen or clip for disputes.`;
    formatRows.push(
      `  (${q(formatId(g, f))}, ${q(g.id)}, ${q(f.name)}, ${q(f.badge)}, ${arr(f.rulePills)}, ${f.supportsRestrictedTeams ? 'true' : 'false'}, ${index}, ${f.teamSize}, ${q(scoreType)}, ${q(f.description)}, ${q(f.defaultTiebreaker)}, ${arr(f.tiebreakers)}, array[5, 10, 25, 50, 100], ${f.matchTimerMins}, 30, 10, ${q(partyUp)}, true)`,
    );
  });
}
const formatsUpsert = `insert into public.h2h_formats
  ${formatColumns}
values
${formatRows.join(',\n')}
on conflict (id) do update set
  game_id = excluded.game_id,
  name = excluded.name,
  badge = excluded.badge,
  rule_pills = excluded.rule_pills,
  supports_restricted_teams = excluded.supports_restricted_teams,
  sort_order = excluded.sort_order,
  team_size = excluded.team_size,
  score_type = excluded.score_type,
  description = excluded.description,
  tiebreaker = excluded.tiebreaker,
  tiebreakers = excluded.tiebreakers,
  entry_fee_tiers = excluded.entry_fee_tiers,
  match_timer_mins = excluded.match_timer_mins,
  confirm_timer_mins = excluded.confirm_timer_mins,
  dispute_window_mins = excluded.dispute_window_mins,
  party_up_instructions = excluded.party_up_instructions,
  is_active = excluded.is_active;`;

/* ------------------------------ rulebooks (mirror src/lib/rulebooks.ts) ------------------------------ */
const warzoneSections = [
  {
    id: 'wz_game_settings',
    title: 'Game Settings',
    content: 'Unless otherwise specified, the following settings must be used for Call of Duty: Warzone (including Hajin Conflict & Resurgence).',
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
    content: 'Players are allowed to kill themselves and/or purposefully lose a fight in order to secure their win if they are ahead in a game while the opponent is dead and waiting to be brought back via Resurgence.',
  },
  {
    id: 'wz_interference',
    title: 'Interference & Obstruction',
    content: "You are not allowed to intentionally interfere with your opponent's attempts to move around the map or secure kills. Additionally, **spamming location pings while dead to distract your opponent is not allowed and will result in a forfeit.**",
  },
  { id: 'wz_kills_while_downed', title: 'Kills While Downed', content: 'All kills count.' },
  {
    id: 'wz_kill_stealing',
    title: 'Kill Stealing',
    content: 'Kill-stealing is not against the rules. You and your opponent may work together to secure kills. "Stealing" kills is allowed and is part of the competitive nature of the match.',
  },
  {
    id: 'wz_tiebreaker',
    title: 'Tiebreaker',
    content: 'The player or duo with **more damage** wins. If you are tied in kills at the end of the game but you have more damage, **add one kill to your score when you report it**.',
  },
  {
    id: 'wz_lag_settings',
    title: 'Lag / Settings',
    content: 'After getting on the plane, any complaints about lag or pre-game settings will not be taken into consideration. No exceptions.',
  },
  {
    id: 'wz_disconnections',
    title: 'Disconnections',
    content: 'If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match.',
  },
];

const fortniteSections = [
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
    content: 'Any kills scored while you’re downed count towards your final score. Kills scored after you die do not count towards your final score (e.g., from traps, or someone that you knocked down bleeding out).',
  },
  {
    id: 'fn_tiebreaker',
    title: 'Tiebreaker',
    content: 'If both sides finish the game with the same amount of kills, play the match again until one side finishes with more kills than the other.',
  },
  {
    id: 'fn_lag_settings',
    title: 'Lag / Settings',
    content: 'After getting on the Battle Bus, any complaints on lag or pre-game settings will not be taken into consideration. No exceptions.',
  },
  {
    id: 'fn_kill_stealing',
    title: 'Kill Stealing',
    content: 'Kill-stealing is not against the rules. You and your opponent may work together to secure kills. "Stealing" kills is allowed and is part of the competitive nature of the match.',
  },
  {
    id: 'fn_interference',
    title: 'Interference & Obstruction',
    content: [
      "In general, you are not allowed to intentionally interfere with your opponent's attempts to move around the map or secure kills. However, interference calls are made strictly at the discretion of our admins.",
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
    content: 'If you lose the game and feel your opponent interfered with your gameplay in any prohibited way, dispute the match by submitting a winning score, explaining in the dispute what happened, and providing video evidence of it happening. **We must have clear proof to warrant a forfeit.**',
  },
  {
    id: 'fn_disconnections',
    title: 'Disconnections',
    content: 'If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match.',
  },
];

const rulebooksUpsert = `insert into public.game_rulebooks (id, game_id, format_name, sections, version, source, published_at, published_by)
values
  ('warzone::all', 'warzone', null, $wz$${JSON.stringify(warzoneSections)}$wz$::jsonb, 2, 'preloaded', now(), 'Marcus Vale (Owner)'),
  ('fortnite::all', 'fortnite', null, $fn$${JSON.stringify(fortniteSections)}$fn$::jsonb, 2, 'preloaded', now(), 'Marcus Vale (Owner)')
on conflict (id) do update set
  sections = excluded.sections,
  version = public.game_rulebooks.version + 1,
  source = 'preloaded',
  published_at = now(),
  published_by = excluded.published_by;`;

// Seed re-runs must not bump the rulebook version (or invalidate players' rules
// acknowledgments) when the sections are unchanged.
const rulebooksSeedUpsert = `insert into public.game_rulebooks (id, game_id, format_name, sections, version, source, published_at, published_by)
values
  ('warzone::all', 'warzone', null, $wz$${JSON.stringify(warzoneSections)}$wz$::jsonb, 2, 'preloaded', now(), 'Marcus Vale (Owner)'),
  ('fortnite::all', 'fortnite', null, $fn$${JSON.stringify(fortniteSections)}$fn$::jsonb, 2, 'preloaded', now(), 'Marcus Vale (Owner)')
on conflict (id) do update set
  sections = excluded.sections,
  version = case
    when public.game_rulebooks.sections is distinct from excluded.sections
      then public.game_rulebooks.version + 1
    else public.game_rulebooks.version
  end,
  source = 'preloaded',
  published_at = case
    when public.game_rulebooks.sections is distinct from excluded.sections then now()
    else public.game_rulebooks.published_at
  end,
  published_by = case
    when public.game_rulebooks.sections is distinct from excluded.sections then excluded.published_by
    else public.game_rulebooks.published_by
  end;`;

/* ------------------------------ tournament templates (mirror platformSeed.ts) ------------------------------ */
const WIN_ADVANCE_IDS = new Set([
  'madden27', 'cfb27', 'nba2k27', 'fc27', 'nhl27', 'mlb26', 'mlb25', 'pga2k25', 'ufc6', 'bo7', 'mw4', 'bo6', 'cod-legacy',
]);
const templates = [];
const brSeeds = [
  { gameId: 'fortnite', bracketMode: '1v1', name: 'Fortnite · 1v1 Zero Build Kill Race (Bo1 or Bo3) · 16-Player Bracket', formatCard: '1v1 Zero Build Kill Race (Bo1 or Bo3)', bracketSize: 16, days: 2 },
  { gameId: 'fortnite', bracketMode: '2v2', name: 'Fortnite · 2v2 Public Squads Kill Race (Uncapped) · 16-Team Bracket', formatCard: '2v2 Public Squads Kill Race (Uncapped)', bracketSize: 16, days: 2 },
  { gameId: 'warzone', bracketMode: '1v1', name: 'Warzone · 1v1 Kill Race (Uncapped) · 32-Player Bracket', formatCard: '1v1 Kill Race (Uncapped)', bracketSize: 32, days: 3 },
  { gameId: 'warzone', bracketMode: '2v2', name: 'Warzone · 2v2 Same-Squad Kill Race (Uncapped) · 16-Team Bracket', formatCard: '2v2 Same-Squad Kill Race (Uncapped)', bracketSize: 16, days: 3 },
  { gameId: 'bf6', bracketMode: '1v1', name: 'Battlefield 6: Redsec · 1v1 Solo Kill Challenge · 16-Player Bracket', formatCard: '1v1 Solo Kill Challenge', bracketSize: 16, days: 4 },
  { gameId: 'bf6', bracketMode: '2v2', name: 'Battlefield 6: Redsec · 2v2 Kill & Score Race · 16-Team Bracket', formatCard: '2v2 Same-Squad Kill & Score Race', bracketSize: 16, days: 4 },
];
for (const seed of brSeeds) {
  templates.push({
    id: `tpl_${seed.gameId}_${seed.bracketMode}_${slugify(seed.formatCard).slice(0, 26)}`,
    gameId: seed.gameId, name: seed.name, mode: seed.bracketMode, formatCard: seed.formatCard,
    size: seed.bracketSize, days: seed.days,
  });
}
GAME_CATALOG.forEach((entry, entryIndex) => {
  if (!WIN_ADVANCE_IDS.has(entry.id)) return;
  const directCards = entry.formats.filter((f) => f.scoreType === 'direct');
  const isShortBracket = ['bo7', 'mw4', 'bo6', 'cod-legacy'].includes(entry.id);
  const isMlb = ['mlb26', 'mlb25'].includes(entry.id);
  const chosen = isMlb
    ? directCards.filter((f) => f.name === 'Regular Teams (3 Innings)' || f.name === 'Diamond Dynasty (3 Innings)')
    : directCards.slice(0, isShortBracket ? 1 : 2);
  chosen.forEach((f, index) => {
    const size = isShortBracket ? 8 : isMlb ? (index === 0 ? 8 : 16) : index === 0 ? 16 : 32;
    templates.push({
      id: `tpl_${entry.id}_${slugify(f.name)}`,
      gameId: entry.id,
      name: `${entry.shortName} · ${f.name} · ${size}-Player Bracket`,
      mode: '1v1',
      formatCard: f.name,
      size,
      days: (entryIndex % 5) + 2,
    });
  });
});
const templateIds = new Set();
for (const t of templates) {
  if (t.name.length > 120) { console.error('template name > 120:', t.name, t.name.length); process.exit(1); }
  if (!t.formatCard || t.formatCard.length > 120) { console.error('bad template card', t); process.exit(1); }
  if (templateIds.has(t.id)) { console.error('duplicate template id', t.id); process.exit(1); }
  if (!formatIds.has(`${t.gameId}__${slugify(t.formatCard)}`)) {
    console.error('template references missing format:', t.gameId, t.formatCard);
    process.exit(1);
  }
  templateIds.add(t.id);
}
const templatesValues = templates.map(
  (t) =>
    `  (${q(t.id)}, ${q(t.gameId)}, ${q(t.name)}, ${q(t.mode)}, ${q(t.formatCard)}, ${t.size}, 'dynamic', '[50, 30, 20]'::jsonb, true, now() - interval '${t.days} days', 'Marcus Vale (Owner)')`,
).join(',\n');
const templatesUpsert = `insert into public.tournament_templates
  (id, game_id, name, bracket_mode, format_card, bracket_size, prize_structure, payout_split, is_active, updated_at, updated_by)
values
${templatesValues}
on conflict (id) do update set
  game_id = excluded.game_id,
  name = excluded.name,
  bracket_mode = excluded.bracket_mode,
  format_card = excluded.format_card,
  bracket_size = excluded.bracket_size,
  prize_structure = excluded.prize_structure,
  payout_split = excluded.payout_split,
  is_active = excluded.is_active;`;

/* ------------------------------ migration ------------------------------ */
const labelList = GAMERTAG_LABELS.map((label) => `      ${q(label)}`).join(',\n');
const migration = `-- ============================================================================
-- 20261223000001_master_game_catalog.sql
--
-- GENERATED FILE — do not edit by hand. Run: npm run gen:catalog
-- Source of truth: src/data/gameCatalog.ts (via scripts/gen-catalog-sql.mjs).
--
-- Replaces the previous 13-title catalog with the Master Game Catalog:
--   * 39 titles across 7 categories (Call of Duty Franchise, Sports & Combat
--     Titles, Tactical, Arena & Extraction Shooters, Battle Royales & Car
--     Soccer, Fighting Games, PC Competitive MOBAs & Tactical, Mobile &
--     Cross-Platform Casual Titles).
--   * ${formatRows.length} selectable format cards with badge pills, rule pills, team sizes,
--     scoring types and tiebreakers.
--   * Required gamertag tag per title (new gamertag_label check list).
--   * Moderate-Risk (Tier 2) flag + standard non-affiliation publisher
--     disclaimer on ARC Raiders, Marvel Rivals, Overwatch 2, Fortnite, Apex
--     Legends, PUBG: BATTLEGROUNDS, Battlefield 6: Redsec, Rocket League,
--     Fall Guys, VALORANT and League of Legends.
--   * Refreshed preloaded Warzone and Fortnite rulebooks.
--   * Owner-created bracket templates on valid format cards are kept; templates
--     that point at removed titles or format cards are deleted.
--   * No changes to wallet/escrow, 10% platform fee, 2% referral commission,
--     2% VIP cashback, 2v2 invite/split flow, private match chat, /watch,
--     AI Stream Sandbox, OBS Broadcast Fleet or Twitch verification.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) games_config — category, risk tier and non-affiliation disclaimer
-- ----------------------------------------------------------------------------
alter table public.games_config
  add column if not exists category text not null default 'Custom',
  add column if not exists risk_tier smallint not null default 1,
  add column if not exists disclaimer text not null default '';

alter table public.games_config drop constraint if exists games_config_risk_tier_check;
alter table public.games_config
  add constraint games_config_risk_tier_check check (risk_tier in (1, 2));

alter table public.games_config drop constraint if exists games_config_disclaimer_check;
alter table public.games_config
  add constraint games_config_disclaimer_check check (char_length(disclaimer) <= 240);

comment on column public.games_config.category is
  'Master Game Catalog category heading (Call of Duty Franchise, Sports & Combat Titles, ...).';
comment on column public.games_config.risk_tier is
  '1 = Standard-Risk, 2 = Moderate-Risk (Tier 2). Tier 2 titles show the non-affiliation disclaimer.';
comment on column public.games_config.disclaimer is
  'Non-affiliation publisher disclaimer shown for Moderate-Risk (Tier 2) titles.';

alter table public.games_config drop constraint if exists games_config_gamertag_label_check;
alter table public.games_config
  add constraint games_config_gamertag_label_check
  check (
    gamertag_label in (
${labelList}
    )
  );

-- ----------------------------------------------------------------------------
-- 2) Remove the previous catalog (format cards and rulebooks of removed
--    titles). Historical matches/tournaments keep their FK rows.
-- ----------------------------------------------------------------------------
delete from public.h2h_formats;
delete from public.game_rulebooks where game_id not in (${ALL_IDS});

-- Legacy titles referenced by historical matches or tournaments stay as
-- inactive rows for foreign-key integrity; every unreferenced old title is deleted.
delete from public.games_config g
where g.id not in (${ALL_IDS})
  and not exists (select 1 from public.tournaments t where t.game_id = g.id)
  and not exists (select 1 from public.matches m where m.game_id = g.id);

update public.games_config set is_active = false where id not in (${ALL_IDS});

-- ----------------------------------------------------------------------------
-- 3) Master Game Catalog — 39 titles across 7 categories
-- ----------------------------------------------------------------------------
${gamesUpsert}

-- ----------------------------------------------------------------------------
-- 4) H2H format cards (${formatRows.length}) with badges and rule pills
-- ----------------------------------------------------------------------------
${formatsUpsert}

-- ----------------------------------------------------------------------------
-- 5) Drop bracket templates that point at removed titles or format cards that
--    no longer exist. Custom templates on valid format cards are preserved.
-- ----------------------------------------------------------------------------
delete from public.tournament_templates t
where t.game_id not in (${ALL_IDS})
   or not exists (
     select 1 from public.h2h_formats f
     where f.game_id = t.game_id and f.name = t.format_card
   );

-- ----------------------------------------------------------------------------
-- 6) Preloaded Warzone and Fortnite rulebooks refreshed for the new modes
-- ----------------------------------------------------------------------------
delete from public.game_rulebooks
where game_id in ('warzone', 'fortnite')
  and format_name is null
  and id not in ('warzone::all', 'fortnite::all');

${rulebooksUpsert}
`;

/* ------------------------------ seed.sql ------------------------------ */
function statementAt(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const end = text.indexOf(';\n', start);
  if (end < 0) return null;
  return text.slice(start, end + 1);
}

let seedSql;
if (existsSync(SEED_PATH)) {
  const oldSeed = readFileSync(SEED_PATH, 'utf8');
  const platformSettings = statementAt(oldSeed, 'insert into public.platform_settings');
  const monetization = statementAt(oldSeed, 'insert into public.monetization_settings');
  const matchRules = statementAt(oldSeed, 'insert into public.match_rules_settings');
  if (!platformSettings || !monetization || !matchRules) {
    console.error('seed.sql: could not find platform_settings / monetization_settings / match_rules_settings blocks.');
    process.exit(1);
  }
  seedSql = `-- ============================================================================
-- VANTA Skill Arena — seed data (reference configuration only)
-- Run after the migrations: supabase db reset (local) / supabase db push --remote --include-seed (hosted)
-- ==== (Master Game Catalog: 39 titles, ${formatRows.length} format cards + rule pills, 7 categories, ${templates.length} bracket templates) ====
-- Catalog section GENERATED from src/data/gameCatalog.ts — run: npm run gen:catalog

${platformSettings}

-- Master Game Catalog — mirrors migration 20261223000001.
${gamesUpsert}

${formatsUpsert}

${rulebooksSeedUpsert}

${monetization}

${matchRules}

-- Tournament Builder bracket templates (${templates.length}: 6 Battle Royale 1v1/2v2 + ${templates.length - 6} Sports/private-match 1v1).
${templatesUpsert}
`;
}

/* ------------------------------ write / check ------------------------------ */
const outputs = [
  [MIGRATION_PATH, migration],
  ...(seedSql ? [[SEED_PATH, seedSql]] : []),
];

if (CHECK) {
  let stale = false;
  for (const [path, content] of outputs) {
    const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (current !== content) {
      console.error(`STALE: ${path.replace(ROOT + '/', '')} does not match src/data/gameCatalog.ts`);
      stale = true;
    }
  }
  if (stale) process.exit(1);
  console.log(`Catalog SQL is in sync (39 games, ${formatRows.length} formats, ${templates.length} templates).`);
} else {
  for (const [path, content] of outputs) writeFileSync(path, content);
  console.log(`Wrote migration and seed: 39 games, ${formatRows.length} formats, ${templates.length} templates, ${GAMERTAG_LABELS.length} gamertag labels.`);
}
