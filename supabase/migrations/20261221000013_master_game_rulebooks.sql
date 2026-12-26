-- ============================================================================
-- VANTA Skill Arena — 0013 Master Game Rulebook System
-- PostgreSQL 15+ / Supabase. Run after 0012.
--
-- * master_rulebook_template — singleton Owner-edited fallback rulebook shown
--   for any game/format without a published custom rulebook.
-- * game_rulebooks — structured rule sections keyed by scope:
--     `${game_id}::all`            = game master rulebook (all formats)
--     `${game_id}::${format_name}` = optional format-specific override
--   Resolution order in live Match Rooms:
--     format override -> game master -> Master Default Template.
-- * matches.rules_ack_key / rules_ack_at — persists the player's
--   "I Have Read & Agree to Game Rules" acknowledgment per rulebook version.
-- * Preloads the exact COD: Warzone and Fortnite rulebooks + starter template.
-- * Public read-only to anon/authenticated; writes only through the Owner-only
--   `admin-game-rulebooks` edge function (service role, audited).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Tables
-- ----------------------------------------------------------------------------
create table if not exists public.master_rulebook_template (
  id boolean primary key default true check (id = true),
  sections jsonb not null default '[]'::jsonb
    check (jsonb_typeof(sections) = 'array' and jsonb_array_length(sections) between 1 and 30),
  version integer not null default 1 check (version >= 1),
  updated_at timestamptz not null default now(),
  updated_by text
);

create table if not exists public.game_rulebooks (
  id text primary key,
  game_id text not null references public.games_config (id) on delete cascade,
  format_name text,
  sections jsonb not null default '[]'::jsonb
    check (jsonb_typeof(sections) = 'array' and jsonb_array_length(sections) between 1 and 30),
  version integer not null default 1 check (version >= 1),
  source text not null default 'custom' check (source in ('preloaded', 'template', 'custom')),
  published_at timestamptz,
  published_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (format_name is null or char_length(format_name) between 1 and 80)
);

create unique index if not exists game_rulebooks_scope_uidx
  on public.game_rulebooks (game_id, coalesce(format_name, ''));

create index if not exists game_rulebooks_game_idx on public.game_rulebooks (game_id);

drop trigger if exists game_rulebooks_updated_at on public.game_rulebooks;
create trigger game_rulebooks_updated_at
  before update on public.game_rulebooks
  for each row execute function public.set_updated_at();

drop trigger if exists master_rulebook_template_updated_at on public.master_rulebook_template;
create trigger master_rulebook_template_updated_at
  before update on public.master_rulebook_template
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2) Match acknowledgment fields
-- ----------------------------------------------------------------------------
alter table public.matches
  add column if not exists rules_ack_key text,
  add column if not exists rules_ack_at timestamptz;

comment on column public.matches.rules_ack_key is
  'Rulebook version key acknowledged by the player in the Match Room (${rulebook_id}@v${version}@${scope_kind}), where scope_kind is template | game | format.';
comment on column public.matches.rules_ack_at is
  'When the player marked "I Have Read & Agree to Game Rules" in the Match Room.';

-- ----------------------------------------------------------------------------
-- 3) RLS — public read (live Match Room rules), no direct client writes
-- ----------------------------------------------------------------------------
alter table public.master_rulebook_template enable row level security;
alter table public.game_rulebooks enable row level security;

drop policy if exists master_rulebook_template_read_all on public.master_rulebook_template;
create policy master_rulebook_template_read_all
  on public.master_rulebook_template for select to anon, authenticated
  using (true);

drop policy if exists game_rulebooks_read_all on public.game_rulebooks;
create policy game_rulebooks_read_all
  on public.game_rulebooks for select to anon, authenticated
  using (true);

revoke insert, update, delete on public.master_rulebook_template from anon, authenticated;
revoke insert, update, delete on public.game_rulebooks from anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4) Preload Master Default Rulebook Template (idempotent)
-- ----------------------------------------------------------------------------
insert into public.master_rulebook_template (id, sections, version, updated_by)
values (
  true,
  $tpl$[
    {"id":"tpl_game_settings","title":"Game Settings","content":"Unless otherwise specified, the following settings must be used for **{{game}} · {{format}}**. Follow every format rule pill shown in the Match Room and lobby."},
    {"id":"tpl_how_to_play","title":"How To Play","content":"- You and your opponent will join the same game and compete to score the most kills or the highest score. The player with the highest final score at the end of the game wins.\n- Set the lobby to the agreed mode and platform, party up with your opponent, and start only when both players are ready."},
    {"id":"tpl_kills_while_downed","title":"Kills While Downed","content":"Kills scored while you are downed count towards your final score. Kills scored after you are eliminated do not count."},
    {"id":"tpl_tiebreaker","title":"Tiebreaker","content":"If both players finish with the same score, the official tiebreaker is **{{tiebreaker}}**. Apply the tiebreaker and report the resolved final score."},
    {"id":"tpl_lag_settings","title":"Lag / Settings","content":"Once the game has started, complaints about lag or pre-game lobby settings will not be taken into consideration. No exceptions."},
    {"id":"tpl_kill_stealing","title":"Kill Stealing","content":"Kill-stealing is not against the rules. You and your opponent may work together to secure kills. \"Stealing\" kills is allowed and is part of the competitive nature of the match."},
    {"id":"tpl_interference","title":"Interference & Obstruction","content":"You are not allowed to intentionally interfere with your opponent's attempts to move around the map, play the objective or secure kills. Interference calls are made at the discretion of our admins."},
    {"id":"tpl_purposeful_death","title":"Purposeful Death/Loss","content":"Players may kill themselves or purposefully lose a fight to secure a win when the rules of the game mode allow it. Do not use a purposeful death to delay the match or avoid reporting a final score."},
    {"id":"tpl_disputes","title":"Dispute & Proof Rules","content":"If you believe your opponent broke a rule, report your score and open a dispute immediately with a clear explanation and video proof. Staff review every dispute within 24 hours. False reports can trigger the false-report penalty ladder."},
    {"id":"tpl_disconnections","title":"Disconnections","content":"If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to your score at the moment you disconnected. Your opponent can continue to play."}
  ]$tpl$::jsonb,
  1,
  'Marcus Vale (Owner)'
)
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- 5) Preload exact COD: Warzone Master Rulebook (all Warzone formats)
-- ----------------------------------------------------------------------------
insert into public.game_rulebooks (id, game_id, format_name, sections, version, source, published_at, published_by)
select
  'warzone::all',
  'warzone',
  null,
  $wz$[
    {"id":"wz_game_settings","title":"Game Settings","content":"Unless otherwise specified, the following settings must be used."},
    {"id":"wz_how_to_play","title":"How To Play","content":"- You and your opponent will join the same Resurgence (or Battle Royale) game as a team and compete to score the most kills. 1v1 matches must be played in the **Resurgence Duos** (or **Battle Royale Duos**) mode. If Duos is not available, use Trios or Quads. The player with the most kills at the end of the game wins.\n- Make sure to set the fill mode to **“No fill”** when you start the game. You and your opponent should be the only players on your squad."},
    {"id":"wz_purposeful_death","title":"Purposeful Death / Loss","content":"Players are allowed to kill themselves and/or purposefully lose a fight in order to secure their win if they are ahead in a game while the opponent is dead and waiting to be brought back via Resurgence."},
    {"id":"wz_interference","title":"Interference & Obstruction","content":"You are not allowed to intentionally interfere with your opponent's attempts to move around the map or secure kills. Additionally, **spamming location pings while dead to distract your opponent is not allowed and will result in a forfeit.**"},
    {"id":"wz_kills_while_downed","title":"Kills While Downed","content":"All kills count."},
    {"id":"wz_kill_stealing","title":"Kill Stealing","content":"Kill-stealing is not against the rules. You and your opponent may work together to secure kills. \"Stealing\" kills is allowed and is part of the competitive nature of the match."},
    {"id":"wz_tiebreaker","title":"Tiebreaker","content":"The player with **more damage** wins. If you and your opponent are tied in kills at the end of the game but you have more damage, **add one kill to your score when you report it**."},
    {"id":"wz_lag_settings","title":"Lag / Settings","content":"After getting on the plane, any complaints about lag or pre-game settings will not be taken into consideration. No exceptions."},
    {"id":"wz_disconnections","title":"Disconnections","content":"If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match."}
  ]$wz$::jsonb,
  1,
  'preloaded',
  now(),
  'Marcus Vale (Owner)'
where exists (select 1 from public.games_config where id = 'warzone')
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- 6) Preload exact Fortnite Master Rulebook (all 6 Fortnite formats)
-- ----------------------------------------------------------------------------
insert into public.game_rulebooks (id, game_id, format_name, sections, version, source, published_at, published_by)
select
  'fortnite::all',
  'fortnite',
  null,
  $fn$[
    {"id":"fn_overview","title":"Overview","content":"You and your opponent will join the same game as a Duo team and compete to score the most kills. The player with the most kills at the end of the game wins."},
    {"id":"fn_kills_while_downed","title":"Kills While Downed","content":"Any kills scored while you’re downed count towards your final score. Kills scored after you die do not count towards your final score (e.g., from traps, or someone that you knocked down bleeding out)."},
    {"id":"fn_tiebreaker","title":"Tiebreaker","content":"If you and your opponent finish the game with the same amount of kills, play the match again until one player finishes with more kills than the other."},
    {"id":"fn_lag_settings","title":"Lag / Settings","content":"After getting on the Battle Bus, any complaints on lag or pre-game settings will not be taken into consideration. No exceptions."},
    {"id":"fn_kill_stealing","title":"Kill Stealing","content":"Kill-stealing is not against the rules. You and your opponent may work together to secure kills. \"Stealing\" kills is allowed and is part of the competitive nature of the match."},
    {"id":"fn_interference","title":"Interference & Obstruction","content":"In general, you are not allowed to intentionally interfere with your opponent's attempts to move around the map or secure kills. However, interference calls are made strictly at the discretion of our admins.\n\n**Not Allowed (Prohibited):**\n- Breaking or purposely weakening any structure that your opponent has built or non-built structures or cover by any means that is actively being used by your opponent.\n- Causing your opponent to miss shots.\n- Building in front of or around your opponent (intentionally preventing movement).\n\n**Allowed:**\n- Attracting other opponents by firing guns around your teammate (opponent).\n- Boxing yourself in around a loot crate or chest.\n- Following your teammate (opponent).\n- Shooting down your own structure and launch pad (if you built them).\n\n*Disclaimer:* Please note that this list is not all-inclusive. There are other possible means of interference. We do our very best to maintain a fair and consistent experience but, as mentioned, all interference calls are strictly at the discretion of our admins."},
    {"id":"fn_reporting_interference","title":"Reporting Interference & Proof","content":"If you lose the game and feel your opponent interfered with your gameplay in any prohibited way, dispute the match by submitting a winning score, explaining in the dispute what happened, and providing video evidence of it happening. **We must have clear proof to warrant a forfeit.**"},
    {"id":"fn_disconnections","title":"Disconnections","content":"If a player disconnects in the pre-game warm-up, the game must be replayed. If you disconnect during gameplay, it is treated like a death. Your score is equal to the number of kills you had when you disconnected. Your opponent can continue to play even after you have disconnected from the match."}
  ]$fn$::jsonb,
  1,
  'preloaded',
  now(),
  'Marcus Vale (Owner)'
where exists (select 1 from public.games_config where id = 'fortnite')
on conflict (id) do nothing;

-- ----------------------------------------------------------------------------
-- 7) Resolved live rulebook view (format override -> game master -> template)
-- ----------------------------------------------------------------------------
drop view if exists public.live_game_rulebooks;
create view public.live_game_rulebooks as
-- One resolved rulebook per game format (format override > game master > template)
select
  g.id as game_id,
  g.name as game_name,
  f.name as format_name,
  coalesce(fb.id, gb.id, g.id || '::all') as rulebook_id,
  case
    when fb.id is not null then 'format'
    when gb.id is not null then 'game'
    else 'template'
  end as scope_kind,
  coalesce(fb.sections, gb.sections, t.sections) as sections,
  coalesce(fb.version, gb.version, t.version, 1) as version,
  coalesce(fb.source, gb.source, 'template') as source,
  coalesce(fb.published_at, gb.published_at, t.updated_at) as published_at,
  coalesce(fb.published_by, gb.published_by, t.updated_by) as published_by
from public.games_config g
join public.h2h_formats f on f.game_id = g.id
left join public.game_rulebooks fb on fb.id = g.id || '::' || f.name
left join public.game_rulebooks gb on gb.game_id = g.id and gb.format_name is null
left join public.master_rulebook_template t on t.id = true
union all
-- Games without format cards: one game-level resolved rulebook
select
  g.id,
  g.name,
  null,
  coalesce(gb.id, g.id || '::all'),
  case when gb.id is not null then 'game' else 'template' end,
  coalesce(gb.sections, t.sections),
  coalesce(gb.version, t.version, 1),
  coalesce(gb.source, 'template'),
  coalesce(gb.published_at, t.updated_at),
  coalesce(gb.published_by, t.updated_by)
from public.games_config g
left join public.game_rulebooks gb on gb.game_id = g.id and gb.format_name is null
left join public.master_rulebook_template t on t.id = true
where not exists (select 1 from public.h2h_formats f where f.game_id = g.id);

grant select on public.live_game_rulebooks to anon, authenticated;
