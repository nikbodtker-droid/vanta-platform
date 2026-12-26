-- ============================================================================
-- VANTA Skill Arena — 0002 Row Level Security
-- Role matrix mirrors src/lib/rbac.ts through public.has_permission().
-- ============================================================================

-- ----------------------------------------------------------------------------
-- Public-safe views (security definer views expose only non-sensitive columns)
-- ----------------------------------------------------------------------------
create or replace view public.public_profiles
with (security_barrier = true) as
select id, username, role, skill_rating, wins, losses, fair_play_score, created_at
from public.profiles;

create or replace view public.staff_roster
with (security_barrier = true) as
select id, username, role, staff_status, shift, tickets_resolved, avg_resolution_mins, last_active_at
from public.profiles
where role <> 'player'
  and public.has_permission('staff.manage');

grant select on public.public_profiles to anon, authenticated;
grant select on public.staff_roster to authenticated;
grant select on public.tournament_finance to anon, authenticated;

-- ----------------------------------------------------------------------------
-- Enable RLS everywhere
-- ----------------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.wallets enable row level security;
alter table public.ledger_transactions enable row level security;
alter table public.platform_settings enable row level security;
alter table public.games_config enable row level security;
alter table public.h2h_formats enable row level security;
alter table public.point_systems enable row level security;
alter table public.tournaments enable row level security;
alter table public.tournament_registrations enable row level security;
alter table public.tournament_submissions enable row level security;
alter table public.matches enable row level security;
alter table public.disputes enable row level security;
alter table public.anti_cheat_flags enable row level security;
alter table public.withdrawals enable row level security;
alter table public.kyc_records enable row level security;
alter table public.support_tickets enable row level security;
alter table public.geo_block_rules enable row level security;
alter table public.geo_blocks enable row level security;
alter table public.staff_audit_logs enable row level security;

-- ============================================================================
-- profiles
-- ============================================================================
create policy profiles_select_own_or_staff
  on public.profiles for select to authenticated
  using (auth.uid() = id or public.has_permission('overview.view'));

-- Players may only edit their own public-facing columns (enforced by column grants below).
create policy profiles_update_self
  on public.profiles for update to authenticated
  using (auth.uid() = id)
  with check (auth.uid() = id);

revoke insert, update, delete on public.profiles from anon, authenticated;
grant update (username, linked_gamertags, twitch_user_id, twitch_created_at) on public.profiles to authenticated;
-- Role, staff_status, kyc_status, state_code, skill_rating, wins/losses are written by
-- SECURITY DEFINER RPCs / service-role edge functions only.

-- ============================================================================
-- wallets & ledger_transactions (read-only for clients; mutations via RPC)
-- ============================================================================
create policy wallets_select_own_or_owner
  on public.wallets for select to authenticated
  using (auth.uid() = user_id or public.has_permission('treasury.view'));

revoke insert, update, delete on public.wallets from anon, authenticated;

create policy ledger_select_own_or_owner
  on public.ledger_transactions for select to authenticated
  using (user_id = auth.uid() or public.has_permission('treasury.view'));

revoke insert, update, delete on public.ledger_transactions from anon, authenticated;
-- The ledger_transactions_guard trigger also blocks UPDATE/DELETE for every role (incl. service_role).

-- ============================================================================
-- Platform configuration (public read, Owner-only write)
-- ============================================================================
create policy platform_settings_read_all
  on public.platform_settings for select to anon, authenticated
  using (true);

create policy platform_settings_update_owner
  on public.platform_settings for update to authenticated
  using (public.has_permission('settings.edit'))
  with check (public.has_permission('settings.edit'));

-- Configuration writes are revoked from clients: the audited admin-* edge functions (service
-- role) are the only writers, so every change lands in staff_audit_logs. The Owner policies
-- below stay as defense-in-depth documentation if you later add audited RPCs.
revoke insert, update, delete on public.platform_settings from anon, authenticated;

create policy games_config_read_all
  on public.games_config for select to anon, authenticated
  using (true);

create policy games_config_insert_owner
  on public.games_config for insert to authenticated
  with check (public.has_permission('settings.edit'));

create policy games_config_update_owner
  on public.games_config for update to authenticated
  using (public.has_permission('settings.edit'))
  with check (public.has_permission('settings.edit'));

create policy games_config_delete_owner
  on public.games_config for delete to authenticated
  using (public.has_permission('settings.edit'));

revoke insert, update, delete on public.games_config from anon, authenticated;

create policy h2h_formats_read_all
  on public.h2h_formats for select to anon, authenticated
  using (true);

create policy h2h_formats_insert_owner
  on public.h2h_formats for insert to authenticated
  with check (public.has_permission('settings.edit'));

create policy h2h_formats_update_owner
  on public.h2h_formats for update to authenticated
  using (public.has_permission('settings.edit'))
  with check (public.has_permission('settings.edit'));

create policy h2h_formats_delete_owner
  on public.h2h_formats for delete to authenticated
  using (public.has_permission('settings.edit'));

revoke insert, update, delete on public.h2h_formats from anon, authenticated;

create policy point_systems_read_all
  on public.point_systems for select to anon, authenticated
  using (true);

create policy point_systems_insert_owner
  on public.point_systems for insert to authenticated
  with check (public.has_permission('settings.edit'));

create policy point_systems_update_owner
  on public.point_systems for update to authenticated
  using (public.has_permission('settings.edit'))
  with check (public.has_permission('settings.edit'));

create policy point_systems_delete_owner
  on public.point_systems for delete to authenticated
  using (public.has_permission('settings.edit'));

revoke insert, update, delete on public.point_systems from anon, authenticated;

-- ============================================================================
-- tournaments
-- ============================================================================
create policy tournaments_read_all
  on public.tournaments for select to anon, authenticated
  using (true);

create policy tournaments_insert_staff
  on public.tournaments for insert to authenticated
  with check (public.has_permission('tournaments.manage'));

create policy tournaments_update_staff
  on public.tournaments for update to authenticated
  using (public.has_permission('tournaments.manage'))
  with check (public.has_permission('tournaments.manage'));

create policy tournaments_delete_staff
  on public.tournaments for delete to authenticated
  using (public.has_permission('tournaments.manage'));

-- Tournaments are created / launched / cancelled only through admin-tournaments (audited).
revoke insert, update, delete on public.tournaments from anon, authenticated;

create policy tournament_registrations_read_all
  on public.tournament_registrations for select to authenticated
  using (true);

-- Registration moves money, so it only happens through register_for_tournament().
revoke insert, update, delete on public.tournament_registrations from anon, authenticated;

create policy tournament_submissions_read_all
  on public.tournament_submissions for select to authenticated
  using (true);

-- Submissions are validated and scored by submit_tournament_result().
revoke insert, update, delete on public.tournament_submissions from anon, authenticated;

-- ============================================================================
-- matches
-- ============================================================================
create policy matches_select_participant_or_staff
  on public.matches for select to authenticated
  using (
    player_a = auth.uid()
    or player_b = auth.uid()
    or public.has_permission('overview.view')
  );

create policy matches_insert_player_or_staff
  on public.matches for insert to authenticated
  with check (player_a = auth.uid() or public.has_permission('disputes.view'));

create policy matches_update_participant_or_staff
  on public.matches for update to authenticated
  using (
    player_a = auth.uid()
    or player_b = auth.uid()
    or public.has_permission('disputes.resolve')
  )
  with check (
    player_a = auth.uid()
    or player_b = auth.uid()
    or public.has_permission('disputes.resolve')
  );

-- Players and staff never write matches directly via PostgREST: creation, score reporting,
-- dispute settlement and completion run through SECURITY DEFINER RPCs / audited edge functions.
revoke insert, update, delete on public.matches from anon, authenticated;

-- ============================================================================
-- disputes & anti_cheat_flags
-- ============================================================================
create policy disputes_select_parties_or_support
  on public.disputes for select to authenticated
  using (
    opened_by = auth.uid()
    or player_a = auth.uid()
    or player_b = auth.uid()
    or public.has_permission('disputes.view')
  );

create policy disputes_insert_party
  on public.disputes for insert to authenticated
  with check (
    opened_by = auth.uid()
    and status = 'open'
    and (
      player_a = auth.uid()
      or player_b = auth.uid()
      or exists (
        select 1 from public.matches m
        where m.id = disputes.match_id
          and auth.uid() in (m.player_a, m.player_b)
      )
    )
  );

-- Outcomes, escalation and evidence lock are written only by resolve_dispute().
revoke update, delete on public.disputes from anon, authenticated;

create policy anti_cheat_flags_select_staff
  on public.anti_cheat_flags for select to authenticated
  using (
    public.has_permission('disputes.view')
    or public.has_permission('enforcement.manage')
  );

create policy anti_cheat_flags_update_resolver
  on public.anti_cheat_flags for update to authenticated
  using (
    public.has_permission('disputes.resolve')
    or public.has_permission('enforcement.manage')
  )
  with check (
    public.has_permission('disputes.resolve')
    or public.has_permission('enforcement.manage')
  );

revoke insert, delete on public.anti_cheat_flags from anon, authenticated;
-- Twitch EventSub / Helix edge functions insert flags with the service role.

-- ============================================================================
-- withdrawals (players read their own; staff with payouts.review read queue)
-- ============================================================================
create policy withdrawals_select_own_or_reviewer
  on public.withdrawals for select to authenticated
  using (
    user_id = auth.uid()
    or public.has_permission('payouts.review')
    or public.has_permission('treasury.view')
  );

revoke insert, update, delete on public.withdrawals from anon, authenticated;
-- request_withdrawal() and review_withdrawal() are the only writers.

-- ============================================================================
-- kyc_records / support_tickets / compliance
-- ============================================================================
create policy kyc_records_select_own_or_reviewer
  on public.kyc_records for select to authenticated
  using (
    user_id = auth.uid()
    or public.has_permission('kyc.review')
    or public.has_permission('compliance.view')
  );

create policy kyc_records_insert_self
  on public.kyc_records for insert to authenticated
  with check (user_id = auth.uid() and status = 'pending');

revoke update, delete on public.kyc_records from anon, authenticated;
-- review_kyc() performs the HR decision (with 18+ and state block checks).

create policy support_tickets_select_own_or_agent
  on public.support_tickets for select to authenticated
  using (player_id = auth.uid() or public.has_permission('tickets.manage'));

create policy support_tickets_insert_own_or_agent
  on public.support_tickets for insert to authenticated
  with check (player_id = auth.uid() or public.has_permission('tickets.manage'));

create policy support_tickets_update_agent
  on public.support_tickets for update to authenticated
  using (public.has_permission('tickets.manage'))
  with check (public.has_permission('tickets.manage'));

revoke delete on public.support_tickets from anon, authenticated;

create policy geo_block_rules_read_all
  on public.geo_block_rules for select to anon, authenticated
  using (true);

revoke insert, update, delete on public.geo_block_rules from anon, authenticated;

create policy geo_blocks_read_compliance
  on public.geo_blocks for select to authenticated
  using (
    public.has_permission('compliance.view')
    or public.has_permission('kyc.review')
  );

revoke insert, update, delete on public.geo_blocks from anon, authenticated;
-- geo_blocks is incremented by a SECURITY DEFINER signup/deposit guard or service role.

-- ============================================================================
-- staff_audit_logs — read by HR / Manager / Owner, write via definer/service only
-- ============================================================================
create policy staff_audit_logs_select_auditors
  on public.staff_audit_logs for select to authenticated
  using (public.has_permission('audit.view'));

revoke all on public.staff_audit_logs from anon, authenticated;
grant select on public.staff_audit_logs to authenticated;
-- No INSERT/UPDATE/DELETE policy: clients cannot write. RPCs (SECURITY DEFINER) and
-- service-role edge functions append entries; the trigger blocks UPDATE/DELETE.

-- ----------------------------------------------------------------------------
-- Table privileges: keep public reference data readable, everything else closed.
-- ----------------------------------------------------------------------------
grant select on public.platform_settings, public.games_config, public.h2h_formats, public.point_systems,
  public.tournaments, public.geo_block_rules to anon, authenticated;
grant select on public.tournament_registrations, public.tournament_submissions, public.matches,
  public.disputes, public.anti_cheat_flags, public.withdrawals, public.kyc_records,
  public.support_tickets, public.geo_blocks, public.wallets, public.ledger_transactions,
  public.profiles to authenticated;
