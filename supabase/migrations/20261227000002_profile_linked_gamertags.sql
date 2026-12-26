-- 20261227000002_profile_linked_gamertags.sql
-- Public read-only list of a player's linked gamertags for the Player Profile page.
-- Returns only the profiles.linked_gamertags map; no private or payout fields.
create or replace function public.get_player_linked_gamertags(p_username text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_map jsonb;
begin
  if coalesce(btrim(p_username), '') = '' then
    return '{}'::jsonb;
  end if;
  select case
           when jsonb_typeof(p.linked_gamertags) = 'object' then p.linked_gamertags
           else '{}'::jsonb
         end
  into v_map
  from public.profiles p
  where lower(p.username) = lower(btrim(p_username))
  limit 1;
  return coalesce(v_map, '{}'::jsonb);
end;
$$;

revoke all on function public.get_player_linked_gamertags(text) from public;
grant execute on function public.get_player_linked_gamertags(text) to anon, authenticated, service_role;
