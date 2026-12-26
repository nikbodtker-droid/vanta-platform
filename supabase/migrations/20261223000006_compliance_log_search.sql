-- ============================================================================
-- Staff Console compliance audit search (service-role only, called by the
-- admin-compliance-logs Edge Function after requireStaff('audit.view')).
-- Searches username / user_id / 2-letter state / receipt id in one query,
-- applies the quick filter groups and returns newest first.
-- ============================================================================
create or replace function public.search_compliance_action_logs(
  p_q text default null,
  p_filter text default 'all',
  p_user_id uuid default null,
  p_state text default null,
  p_action_type text default null,
  p_limit integer default 500
) returns setof public.compliance_action_logs
language sql
stable
security definer
set search_path = public
as $$
  with params as (
    select
      lower(btrim(coalesce(p_q, ''))) as q,
      lower(btrim(coalesce(p_filter, 'all'))) as flt,
      least(2000, greatest(1, coalesce(p_limit, 500))) as lim
  )
  select l.*
  from public.compliance_action_logs l
  cross join params p
  where (p_user_id is null or l.user_id = p_user_id)
    and (p_state is null or upper(l.verified_state) = upper(p_state))
    and (p_action_type is null or l.action_type = upper(p_action_type))
    and (
      case p.flt
        when 'geo' then l.action_type = 'GEO_CONSENT_CHECK'
        when 'deposits' then l.action_type = 'DEPOSIT_APPROVED'
        when 'entries' then l.action_type in ('PAID_H2H_ENTRY_APPROVED', 'TOURNAMENT_ENTRY_APPROVED')
        when 'withdrawals' then l.action_type = 'WITHDRAWAL_APPROVED'
        when 'blocked' then l.action_type = 'ACTION_BLOCKED_GEO'
        else true
      end
    )
    and (
      p.q = ''
      or l.username ilike '%' || p.q || '%'
      or lower(coalesce(l.verified_state, '')) like '%' || p.q || '%'
      or l.user_id::text ilike '%' || p.q || '%'
      or l.geo_receipt_id::text ilike '%' || p.q || '%'
    )
  order by l.created_at desc, l.log_id desc
  limit (select lim from params);
$$;

revoke all on function public.search_compliance_action_logs(text, text, uuid, text, text, integer) from public, anon, authenticated;
grant execute on function public.search_compliance_action_logs(text, text, uuid, text, text, integer) to service_role;
