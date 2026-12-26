-- VIP subscription perk: active VIP Pass members unlock the affiliate program
-- immediately. They skip the Standard unlock gate (10 paid H2H matches OR
-- 1 paid tournament entry). Cancelling returns the player to the Standard gate
-- using any milestone progress they already have.

create or replace function public.affiliate_unlocked(p_user uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select (
    public.is_vip_active(p_user)
    or
    (select count(*) from public.matches
      where entry_fee > 0 and status = 'completed'
        and (player_a = p_user or player_b = p_user)) >= m.affiliate_unlock_h2h
    or
    (select count(*) from public.tournament_registrations r
      join public.tournaments t on t.id = r.tournament_id
      where r.user_id = p_user and t.entry_fee > 0 and t.status <> 'cancelled') >= m.affiliate_unlock_tournaments
  )
  from public.monetization_settings m
  where m.id;
$$;

revoke all on function public.affiliate_unlocked(uuid) from public, anon, authenticated;
grant execute on function public.affiliate_unlocked(uuid) to service_role;
