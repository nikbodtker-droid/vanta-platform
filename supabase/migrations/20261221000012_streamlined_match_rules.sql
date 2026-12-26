-- ============================================================================
-- VANTA Skill Arena — 0012 Streamlined match timers, 100% expiry refund &
-- removal of check-in / no-show strikes / abandonment fee
-- PostgreSQL 15+ / Supabase. Run after 0011.
--
-- * Owner rule set now mirrors src/types.ts MatchRulesSettings:
--     match_expiration_mins (default 120 = 2 hours / 02:00:00)
--     score_confirm_mins    (default 10 = silent-opponent fallback only)
--     dispute_evidence_mins (default 10)
--     async_bracket_advancement + tournament play/grace/audit clocks + strike_tiers
-- * Removes no_show_timer_mins, max_no_show_strikes, abandonment_refund_pct,
--   profile no-show counters/cooldown, match check-in/no-show/abandonment
--   columns, and the apply_no_show_strike / claim_match_no_show RPCs.
-- * Replaces expire_abandoned_match with expire_unplayed_match: a live match
--   past match_deadline with NO score on file expires automatically and both
--   players receive a 100% refund to their original Play Credits / cash split
--   with $0 platform fee and no Skill Rating penalty. A match with a score on
--   file (score_reported / awaiting confirmation) is never expired or refunded.
--   Ledger title is exactly: Match Expired (Unplayed) — 100% Refund
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Owner rules: keep only the two active H2H timers (+ existing tournament clocks)
-- ----------------------------------------------------------------------------
alter table public.match_rules_settings
  alter column match_expiration_mins set default 120,
  alter column score_confirm_mins set default 10;

alter table public.match_rules_settings
  drop constraint if exists match_rules_settings_match_expiration_mins_check;
alter table public.match_rules_settings
  add constraint match_rules_settings_match_expiration_mins_check
  check (match_expiration_mins between 5 and 720);

alter table public.match_rules_settings
  drop constraint if exists match_rules_settings_score_confirm_mins_check;
alter table public.match_rules_settings
  add constraint match_rules_settings_score_confirm_mins_check
  check (score_confirm_mins between 1 and 60);

update public.match_rules_settings
   set match_expiration_mins = least(greatest(coalesce(match_expiration_mins, 120), 5), 720),
       score_confirm_mins = least(greatest(coalesce(score_confirm_mins, 10), 1), 60)
 where id = true;

alter table public.match_rules_settings
  drop column if exists no_show_timer_mins,
  drop column if exists max_no_show_strikes,
  drop column if exists abandonment_refund_pct;

-- ----------------------------------------------------------------------------
-- 2) Remove legacy RPCs (no-show claim + strike + abandonment expiry)
-- ----------------------------------------------------------------------------
drop function if exists public.claim_match_no_show(uuid, text, jsonb);
drop function if exists public.apply_no_show_strike(uuid, uuid, text, text, uuid, public.app_role);
drop function if exists public.expire_abandoned_match(uuid, uuid, public.app_role);

-- ----------------------------------------------------------------------------
-- 3) Profiles: remove no-show counters + cooldown
-- ----------------------------------------------------------------------------
alter table public.profiles drop constraint if exists profiles_strikes_non_negative;
alter table public.profiles
  drop column if exists no_show_strikes,
  drop column if exists no_show_cooldown_until;
alter table public.profiles drop constraint if exists profiles_false_report_strikes_non_negative;
alter table public.profiles
  add constraint profiles_false_report_strikes_non_negative check (false_report_strikes >= 0);

-- ----------------------------------------------------------------------------
-- 4) Strikes: false-report ladder only
-- ----------------------------------------------------------------------------
alter table public.strikes drop constraint if exists strikes_kind_check;
alter table public.strikes drop constraint if exists strikes_action_check;
delete from public.strikes where kind = 'no_show';
alter table public.strikes alter column action set default 'warning';
alter table public.strikes drop constraint if exists strikes_kind_false_report_check;
alter table public.strikes drop constraint if exists strikes_action_false_report_check;
alter table public.strikes
  add constraint strikes_kind_false_report_check check (kind = 'false_report'),
  add constraint strikes_action_false_report_check
  check (action in ('warning', 'suspend_24h', 'suspend_3d', 'suspend_7d', 'ban'));

-- ----------------------------------------------------------------------------
-- 5) Matches: remove check-in / no-show / abandonment fields; add 100% refund field
-- ----------------------------------------------------------------------------
alter table public.matches
  drop column if exists check_in_deadline,
  drop column if exists no_show_claim,
  drop column if exists abandonment_refund,
  drop column if exists abandonment_fee,
  drop column if exists sr_deduction;

alter table public.matches
  add column if not exists expiration_refund numeric(10, 2) not null default 0;

alter table public.matches drop constraint if exists matches_expiration_refund_non_negative;
alter table public.matches
  add constraint matches_expiration_refund_non_negative check (expiration_refund >= 0);

update public.matches
   set expiration_refund = entry_fee
 where status = 'expired'
   and expiration_refund = 0
   and entry_fee > 0
   and player_a_score is null
   and player_b_score is null;

-- ----------------------------------------------------------------------------
-- 6) Exact expiration RPC: 100% refund, $0 fee, no SR penalty, no refund when
--    a score is already on file. Idempotent via match row lock + status check
--    and the unique (type, reference) ledger index.
-- ----------------------------------------------------------------------------
create or replace function public.expire_unplayed_match(
  p_match_id uuid,
  p_actor uuid default null,
  p_actor_role public.app_role default 'manager'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_match public.matches;
  v_player uuid;
  v_spend jsonb;
  v_refund numeric;
  v_refunded_credits numeric;
  v_refunds jsonb := '[]'::jsonb;
begin
  select * into v_match from public.matches where id = p_match_id for update;
  if not found then
    raise exception 'MATCH_NOT_FOUND';
  end if;

  -- Never expire a match that already has a score report or is not live.
  if v_match.status <> 'live'
     or v_match.match_deadline is null
     or v_match.match_deadline > now()
     or v_match.player_a_score is not null
     or v_match.player_b_score is not null
     or v_match.score_reported_by is not null then
    return jsonb_build_object('expired', false);
  end if;

  v_refund := round(coalesce(v_match.entry_fee, 0), 2);

  foreach v_player in array array[v_match.player_a, v_match.player_b] loop
    if v_player is null then
      continue;
    end if;
    v_spend := case
      when v_player = v_match.player_a then coalesce(v_match.player_a_spend, '{}'::jsonb)
      else coalesce(v_match.player_b_spend, '{}'::jsonb)
    end;
    v_refunded_credits := round(least(v_refund, greatest(0, coalesce((v_spend ->> 'play_credits')::numeric, 0))), 2);

    if v_refund > 0 then
      perform public.refund_entry_split(
        v_player,
        v_refund,
        jsonb_build_object('play_credits', v_refunded_credits),
        'expire-refund:' || v_match.id::text || ':' || v_player::text,
        'Match Expired (Unplayed) — 100% Refund',
        v_match.format_name
          || ' · no score submitted before 00:00:00 · Play Credits $'
          || to_char(v_refunded_credits, 'FM999999990.00')
          || ' + Available Cash $'
          || to_char(v_refund - v_refunded_credits, 'FM999999990.00')
          || ' returned to original buckets · $0 platform fee · no SR penalty',
        v_match.entry_fee
      );
    end if;

    v_refunds := v_refunds || jsonb_build_array(jsonb_build_object(
      'user_id', v_player,
      'refund', v_refund,
      'play_credits', v_refunded_credits,
      'cash', round(v_refund - v_refunded_credits, 2)
    ));
  end loop;

  update public.matches
  set status = 'expired',
      expired_at = now(),
      winner_id = null,
      expiration_refund = v_refund
  where id = v_match.id;

  return jsonb_build_object(
    'expired', true,
    'match_id', v_match.id,
    'refund', v_refund,
    'fee', 0,
    'sr_deduction', 0,
    'refunds', v_refunds
  );
end;
$$;

revoke all on function public.expire_unplayed_match(uuid, uuid, public.app_role) from public, anon, authenticated;
grant execute on function public.expire_unplayed_match(uuid, uuid, public.app_role) to service_role;
