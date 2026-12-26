-- ============================================================================
-- VANTA Skill Arena — 20261225000002_ai_vision_state_machine.sql
-- Part 2 of the AI referee pipeline: Module B/C state persistence.
--
-- Changes:
--   1) anti_cheat_signals gains two Module C signal types:
--        * early_forfeit      — Active Gameplay -> Main Menu/Lobby, no end screen
--        * stream_interrupted — Twitch stream.offline drop longer than 15 s
--   2) New table match_integrity_states (H2H or bracket tournament match):
--      latest game state, review state (e.g. INTERRUPTED_REVIEW), spectate
--      freeze flag, emitted stats and final result per player stream.
--
-- No existing game, format, scoring rule, role or other table is modified.
-- Access: staff with disputes.view can SELECT (RLS); all writes are
-- service-role only (the Python AI Vision Worker). No anon access.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Extend the anti-cheat signal type list with the Module C signals
-- ----------------------------------------------------------------------------
alter table public.anti_cheat_signals
  drop constraint if exists anti_cheat_signals_signal_type_check;

alter table public.anti_cheat_signals
  add constraint anti_cheat_signals_signal_type_check check (signal_type in (
    'stream_offline', 'vod_disabled', 'clips_disabled', 'low_bitrate', 'low_resolution', 'wrong_fps',
    'hud_blocked', 'gamertag_mismatch', 'hud_mismatch', 'pre_recorded_feed', 'no_frame_heartbeat',
    'audio_blocked', 'viewer_brigading', 'account_sharing', 'impossible_score', 'score_mismatch',
    'early_forfeit', 'stream_interrupted', 'other'
  ));

-- ----------------------------------------------------------------------------
-- 2) match_integrity_states (per match + player stream)
-- ----------------------------------------------------------------------------
create table if not exists public.match_integrity_states (
  id uuid primary key default gen_random_uuid(),
  -- Stable key used by the worker's PostgREST upsert:
  --   h2h:<h2h_match_id>:<player_slot>
  --   tour:<tournament_id>:<tournament_match_id>:<player_slot>
  scope_key text not null unique
    check (char_length(scope_key) between 8 and 240 and (scope_key like 'h2h:%' or scope_key like 'tour:%')),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  player_slot text not null check (player_slot in ('player1', 'player2')),
  -- Informational game id (text, not a games_config FK): the worker also accepts
  -- bundled-template games that are not rows in games_config (Counter-Strike 2).
  game_id text check (game_id is null or char_length(game_id) between 1 and 80),
  twitch_login text,
  game_state text not null default 'WAITING' check (game_state in (
    'WAITING', 'WARMUP', 'PLANE_INFIL', 'ACTIVE', 'SPECTATING', 'END_SCREEN', 'FINAL', 'EARLY_FORFEIT'
  )),
  review_state text not null default 'NONE' check (review_state in (
    'NONE', 'INTERRUPTED_REVIEW', 'EARLY_FORFEIT_REVIEW'
  )),
  early_forfeit boolean not null default false,
  spectator_frozen boolean not null default false,
  -- Latest emitted stats: { "kills": 4, "damage": 812, "placement": 3, ... }
  stats jsonb not null default '{}'::jsonb check (jsonb_typeof(stats) = 'object'),
  -- Final voted result: outcome, stats, summary, tiebreaker metadata, ...
  final_result jsonb check (final_result is null or jsonb_typeof(final_result) = 'object'),
  stream_offline_since timestamptz,
  offline_seconds numeric(10, 2) check (offline_seconds is null or offline_seconds >= 0),
  last_frame_at timestamptz,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Exactly one match scope: either a H2H match or a bracket tournament match.
  constraint match_integrity_states_match_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  -- A tournament match always carries its tournament.
  constraint match_integrity_states_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null)),
  -- INTERRUPTED_REVIEW only makes sense with a recorded offline duration.
  constraint match_integrity_states_interrupted_check check (
    review_state <> 'INTERRUPTED_REVIEW' or (offline_seconds is not null or stream_offline_since is not null)
  )
);

create index if not exists match_integrity_states_h2h_idx
  on public.match_integrity_states (h2h_match_id)
  where h2h_match_id is not null;
create index if not exists match_integrity_states_tournament_idx
  on public.match_integrity_states (tournament_id, tournament_match_id)
  where tournament_match_id is not null;
create index if not exists match_integrity_states_review_idx
  on public.match_integrity_states (review_state, updated_at desc)
  where review_state <> 'NONE';

create trigger match_integrity_states_updated_at
  before update on public.match_integrity_states
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3) Row level security + grants (same staff-only read rule as Part 1)
-- ----------------------------------------------------------------------------
alter table public.match_integrity_states enable row level security;

revoke all on public.match_integrity_states from anon, authenticated;
grant select on public.match_integrity_states to authenticated;
grant all on public.match_integrity_states to service_role;

drop policy if exists match_integrity_states_staff_read on public.match_integrity_states;
create policy match_integrity_states_staff_read on public.match_integrity_states
  for select to authenticated using (public.has_permission('disputes.view'));

comment on table public.match_integrity_states is
  'AI Vision Worker state per player stream for H2H (h2h_match_id) and bracket tournament (tournament_id + tournament_match_id) matches. Marks INTERRUPTED_REVIEW after a >15s Twitch stream.offline drop. Written by service role only.';
comment on column public.match_integrity_states.scope_key is
  'Upsert key: h2h:<h2h_match_id>:<player_slot> or tour:<tournament_id>:<tournament_match_id>:<player_slot>.';
comment on column public.match_integrity_states.review_state is
  'Staff review state: NONE, INTERRUPTED_REVIEW (stream offline >15s mid-match) or EARLY_FORFEIT_REVIEW.';
