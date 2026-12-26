-- ============================================================================
-- VANTA Skill Arena — 20261225000001_ai_referee_pipeline.sql
-- Part 1 of the AI referee pipeline: durable tables shared by Head-to-Head
-- matches and Bracket Tournament matches. Every match-scoped row carries
-- exactly one of h2h_match_id (supabase matches.id) or tournament_match_id
-- (tournaments.bracket[].id text) plus its tournament_id.
--
-- Tables:
--   * game_ocr_templates    — per-game OCR regions for HUD / gamertag reads
--   * dispute_cases         — AI referee dispute cases (H2H + tournament)
--   * match_telemetry       — stream, VOD, clip, bitrate, HUD, marker samples
--   * ai_evidence_artifacts — frames, clips, VOD links, OCR crops, reports
--   * anti_cheat_signals    — gatekeeper / AI referee integrity signals
--   * player_dispute_strikes — strike ledger for false reports / cheating
--
-- Access: staff with disputes.view can SELECT (RLS); all writes are
-- service-role only (Edge Functions / the Python AI referee). No existing
-- table, role, game, format or scoring rule is modified by this migration.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) game_ocr_templates (game-scoped, not match-scoped)
-- ----------------------------------------------------------------------------
create table if not exists public.game_ocr_templates (
  id uuid primary key default gen_random_uuid(),
  game_id text not null references public.games_config (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 64),
  version integer not null default 1 check (version >= 1),
  -- What the template reads: 'gamertag' is used by the pre-match HUD check.
  hud_type text not null default 'gamertag'
    check (hud_type in ('gamertag', 'scoreboard', 'kills', 'placement', 'timer', 'other')),
  frame_width integer check (frame_width is null or frame_width > 0),
  frame_height integer check (frame_height is null or frame_height > 0),
  -- Normalized crop boxes: [{ "id": "gamertag", "x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06, "pattern": "^[A-Za-z0-9_#]{3,24}$" }]
  regions jsonb not null default '[]'::jsonb check (jsonb_typeof(regions) = 'array'),
  -- Parser hints (threshold, scale, invert, player_color_filter, ...).
  preprocessing jsonb not null default '{}'::jsonb check (jsonb_typeof(preprocessing) = 'object'),
  match_patterns text[] not null default '{}',
  ocr_engine text not null default 'tesseract',
  is_active boolean not null default true,
  notes text,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint game_ocr_templates_game_name_version_key unique (game_id, name, version)
);

-- Only one active template per game and HUD type at a time.
create unique index if not exists game_ocr_templates_active_idx
  on public.game_ocr_templates (game_id, hud_type)
  where is_active;

create trigger game_ocr_templates_updated_at
  before update on public.game_ocr_templates
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2) dispute_cases (H2H or bracket tournament match)
-- ----------------------------------------------------------------------------
create table if not exists public.dispute_cases (
  id uuid primary key default gen_random_uuid(),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  -- Link to the existing staff disputes table when the legacy review flow is used.
  legacy_dispute_id uuid references public.disputes (id) on delete set null,
  game_id text references public.games_config (id) on delete set null,
  opened_by uuid references public.profiles (id) on delete set null,
  player_a uuid references public.profiles (id) on delete set null,
  player_b uuid references public.profiles (id) on delete set null,
  case_type text not null default 'score_dispute'
    check (case_type in ('score_dispute', 'stream_issue', 'cheating', 'disconnect', 'vod_missing', 'hud_mismatch', 'other')),
  status text not null default 'open'
    check (status in ('open', 'under_review', 'escalated', 'resolved', 'voided')),
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
  reason text not null check (char_length(reason) between 3 and 500),
  details text,
  claimed_score_a integer check (claimed_score_a is null or claimed_score_a >= 0),
  claimed_score_b integer check (claimed_score_b is null or claimed_score_b >= 0),
  resolution text
    check (resolution is null or resolution in (
      'award_player_a', 'award_player_b', 'void', 'replay', 'no_action', 'upheld', 'overturned'
    )),
  resolution_note text,
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_at timestamptz,
  escalated_by uuid references public.profiles (id) on delete set null,
  escalated_at timestamptz,
  ai_summary text,
  ai_confidence numeric(5, 4) check (ai_confidence is null or ai_confidence between 0 and 1),
  evidence_deadline timestamptz,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Exactly one match scope: either a H2H match or a bracket tournament match.
  constraint dispute_cases_match_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  -- A tournament match always carries its tournament.
  constraint dispute_cases_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null)),
  constraint dispute_cases_distinct_players_check check (player_b is null or player_a is null or player_b <> player_a)
);

create index if not exists dispute_cases_h2h_idx on public.dispute_cases (h2h_match_id, created_at desc)
  where h2h_match_id is not null;
create index if not exists dispute_cases_tournament_idx
  on public.dispute_cases (tournament_id, tournament_match_id, created_at desc)
  where tournament_match_id is not null;
create index if not exists dispute_cases_status_idx on public.dispute_cases (status, created_at desc);
create index if not exists dispute_cases_legacy_idx on public.dispute_cases (legacy_dispute_id)
  where legacy_dispute_id is not null;

-- At most one live case per match (H2H or tournament), so settlement cannot run twice.
create unique index if not exists dispute_cases_one_active_h2h_idx
  on public.dispute_cases (h2h_match_id)
  where h2h_match_id is not null and status in ('open', 'under_review', 'escalated');
create unique index if not exists dispute_cases_one_active_tournament_idx
  on public.dispute_cases (tournament_id, tournament_match_id)
  where tournament_match_id is not null and status in ('open', 'under_review', 'escalated');

create trigger dispute_cases_updated_at
  before update on public.dispute_cases
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3) match_telemetry (H2H or bracket tournament match)
-- ----------------------------------------------------------------------------
create table if not exists public.match_telemetry (
  id bigint generated always as identity primary key,
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  player_slot text check (player_slot is null or player_slot in ('player1', 'player2')),
  -- What the sample records. Gatekeeper samples use the first six kinds.
  kind text not null check (kind in (
    'stream_status', 'vod_status', 'clip_status', 'bitrate', 'hud_check', 'marker',
    'scoreboard', 'ocr', 'frame_heartbeat', 'audio', 'other'
  )),
  source text not null default 'ai_referee'
    check (source in ('ai_referee', 'gatekeeper', 'twitch_helix', 'streamlink', 'ffprobe', 'hud_ocr', 'staff', 'system')),
  twitch_user_id text,
  twitch_login text,
  stream_id text,
  stream_started_at timestamptz,
  -- Synced video / match clock when the sample was taken.
  clock_seconds numeric(12, 2) check (clock_seconds is null or clock_seconds >= 0),
  recorded_at timestamptz not null default now(),
  passed boolean,
  detail text,
  -- Raw sample: { "type": "live", "started_at": "...", "bitrate_kbps": 6200, "width": 1920, "height": 1080, "fps": 60, ... }
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  created_at timestamptz not null default now(),
  constraint match_telemetry_match_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  constraint match_telemetry_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null))
);

create index if not exists match_telemetry_h2h_idx on public.match_telemetry (h2h_match_id, recorded_at desc)
  where h2h_match_id is not null;
create index if not exists match_telemetry_tournament_idx
  on public.match_telemetry (tournament_id, tournament_match_id, recorded_at desc)
  where tournament_match_id is not null;
create index if not exists match_telemetry_kind_idx on public.match_telemetry (kind, recorded_at desc);

-- ----------------------------------------------------------------------------
-- 4) ai_evidence_artifacts (H2H or bracket tournament match)
-- ----------------------------------------------------------------------------
create table if not exists public.ai_evidence_artifacts (
  id uuid primary key default gen_random_uuid(),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  player_slot text check (player_slot is null or player_slot in ('player1', 'player2')),
  artifact_type text not null check (artifact_type in (
    'frame', 'clip', 'vod', 'ocr_crop', 'hud_capture', 'screenshot', 'json_report', 'other'
  )),
  source text not null default 'ai_referee'
    check (source in ('ai_referee', 'gatekeeper', 'twitch_helix', 'streamlink', 'ffprobe', 'player_upload', 'staff')),
  storage_bucket text,
  storage_path text,
  url text,
  twitch_video_id text,
  twitch_clip_id text,
  video_seconds numeric(12, 2) check (video_seconds is null or video_seconds >= 0),
  mime_type text,
  byte_size bigint check (byte_size is null or byte_size >= 0),
  sha256 text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  label text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  constraint ai_evidence_artifacts_match_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  constraint ai_evidence_artifacts_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null)),
  -- Every artifact must point at something retrievable or link to a case.
  constraint ai_evidence_artifacts_locator_check check (
    url is not null or storage_path is not null or twitch_clip_id is not null
    or twitch_video_id is not null or dispute_case_id is not null
  )
);

create index if not exists ai_evidence_artifacts_h2h_idx on public.ai_evidence_artifacts (h2h_match_id, created_at desc)
  where h2h_match_id is not null;
create index if not exists ai_evidence_artifacts_tournament_idx
  on public.ai_evidence_artifacts (tournament_id, tournament_match_id, created_at desc)
  where tournament_match_id is not null;
create index if not exists ai_evidence_artifacts_case_idx on public.ai_evidence_artifacts (dispute_case_id)
  where dispute_case_id is not null;

-- ----------------------------------------------------------------------------
-- 5) anti_cheat_signals (H2H or bracket tournament match)
-- ----------------------------------------------------------------------------
create table if not exists public.anti_cheat_signals (
  id uuid primary key default gen_random_uuid(),
  h2h_match_id uuid references public.matches (id) on delete cascade,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete cascade,
  dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  player_id uuid references public.profiles (id) on delete set null,
  player_slot text check (player_slot is null or player_slot in ('player1', 'player2')),
  signal_type text not null check (signal_type in (
    'stream_offline', 'vod_disabled', 'clips_disabled', 'low_bitrate', 'low_resolution', 'wrong_fps',
    'hud_blocked', 'gamertag_mismatch', 'hud_mismatch', 'pre_recorded_feed', 'no_frame_heartbeat',
    'audio_blocked', 'viewer_brigading', 'account_sharing', 'impossible_score', 'score_mismatch', 'other'
  )),
  severity text not null default 'medium' check (severity in ('info', 'low', 'medium', 'high', 'critical')),
  status text not null default 'open' check (status in ('open', 'confirmed', 'dismissed', 'resolved')),
  source text not null default 'ai_referee'
    check (source in ('ai_referee', 'gatekeeper', 'twitch_helix', 'streamlink', 'ffprobe', 'hud_ocr', 'staff_report', 'system')),
  detail text not null,
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  twitch_video_id text,
  video_seconds numeric(12, 2) check (video_seconds is null or video_seconds >= 0),
  observed_at timestamptz not null default now(),
  resolved_by uuid references public.profiles (id) on delete set null,
  resolved_at timestamptz,
  resolution_note text,
  created_at timestamptz not null default now(),
  constraint anti_cheat_signals_match_scope_check check ((h2h_match_id is not null) <> (tournament_match_id is not null)),
  constraint anti_cheat_signals_tournament_scope_check check ((tournament_match_id is null) = (tournament_id is null))
);

create index if not exists anti_cheat_signals_h2h_idx on public.anti_cheat_signals (h2h_match_id, created_at desc)
  where h2h_match_id is not null;
create index if not exists anti_cheat_signals_tournament_idx
  on public.anti_cheat_signals (tournament_id, tournament_match_id, created_at desc)
  where tournament_match_id is not null;
create index if not exists anti_cheat_signals_case_idx on public.anti_cheat_signals (dispute_case_id)
  where dispute_case_id is not null;
create index if not exists anti_cheat_signals_player_idx on public.anti_cheat_signals (player_id, status, created_at desc)
  where player_id is not null;

-- ----------------------------------------------------------------------------
-- 6) player_dispute_strikes (player-scoped; optional match/case linkage)
-- ----------------------------------------------------------------------------
create table if not exists public.player_dispute_strikes (
  id uuid primary key default gen_random_uuid(),
  player_id uuid not null references public.profiles (id) on delete cascade,
  dispute_case_id uuid references public.dispute_cases (id) on delete set null,
  anti_cheat_signal_id uuid references public.anti_cheat_signals (id) on delete set null,
  h2h_match_id uuid references public.matches (id) on delete set null,
  tournament_match_id text check (tournament_match_id is null or char_length(tournament_match_id) between 1 and 120),
  tournament_id text references public.tournaments (id) on delete set null,
  strike_type text not null
    check (strike_type in ('false_dispute', 'false_report', 'cheating', 'evidence_tampering', 'repeat_offense', 'other')),
  points integer not null default 1 check (points between 1 and 100),
  reason text not null check (char_length(reason) between 3 and 500),
  status text not null default 'active' check (status in ('active', 'expired', 'overturned')),
  issued_by uuid references public.profiles (id) on delete set null,
  expires_at timestamptz,
  overturned_by uuid references public.profiles (id) on delete set null,
  overturned_at timestamptz,
  overturned_reason text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint player_dispute_strikes_tournament_scope_check check (tournament_match_id is null or tournament_id is not null)
);

create index if not exists player_dispute_strikes_player_idx
  on public.player_dispute_strikes (player_id, status, created_at desc);
create index if not exists player_dispute_strikes_case_idx on public.player_dispute_strikes (dispute_case_id)
  where dispute_case_id is not null;
-- One active strike of a given type per player per dispute case.
create unique index if not exists player_dispute_strikes_case_unique_idx
  on public.player_dispute_strikes (dispute_case_id, player_id, strike_type)
  where dispute_case_id is not null and status = 'active';

create trigger player_dispute_strikes_updated_at
  before update on public.player_dispute_strikes
  for each row execute function public.set_updated_at();

-- ----------------------------------------------------------------------------
-- 7) Row level security + grants
--    Staff with disputes.view can read. Writes are service-role only.
-- ----------------------------------------------------------------------------
alter table public.game_ocr_templates enable row level security;
alter table public.dispute_cases enable row level security;
alter table public.match_telemetry enable row level security;
alter table public.ai_evidence_artifacts enable row level security;
alter table public.anti_cheat_signals enable row level security;
alter table public.player_dispute_strikes enable row level security;

do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'game_ocr_templates', 'dispute_cases', 'match_telemetry',
    'ai_evidence_artifacts', 'anti_cheat_signals', 'player_dispute_strikes'
  ] loop
    execute format('revoke all on public.%I from anon, authenticated', tbl);
    execute format('grant select on public.%I to authenticated', tbl);
    execute format('grant all on public.%I to service_role', tbl);
    execute format('drop policy if exists %I on public.%I', tbl || '_staff_read', tbl);
    execute format(
      'create policy %I on public.%I for select to authenticated using (public.has_permission(''disputes.view''))',
      tbl || '_staff_read', tbl
    );
  end loop;
end
$$;

revoke all on sequence public.match_telemetry_id_seq from anon, authenticated;
grant usage, select on sequence public.match_telemetry_id_seq to service_role;

comment on table public.match_telemetry is
  'AI referee telemetry samples for H2H (h2h_match_id) and bracket tournament (tournament_id + tournament_match_id) matches. Written by service role only.';
comment on table public.ai_evidence_artifacts is
  'Stored evidence (frames, clips, VOD links, OCR crops, reports) for AI referee reviews and dispute cases.';
comment on table public.game_ocr_templates is
  'Versioned per-game OCR templates used by the AI referee HUD / gamertag checks.';
comment on table public.dispute_cases is
  'AI referee dispute cases for H2H and bracket tournament matches. At most one live case per match.';
comment on table public.anti_cheat_signals is
  'Gatekeeper and AI referee integrity signals (stream, VOD, clips, bitrate, HUD, heartbeat, score mismatch).';
comment on table public.player_dispute_strikes is
  'Strike ledger for false disputes, false reports and confirmed cheating. One active strike per case/player/type.';
