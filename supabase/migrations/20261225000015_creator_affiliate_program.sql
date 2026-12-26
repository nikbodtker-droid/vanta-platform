-- ============================================================================
-- VANTA Skill Arena — 0015 Content Creator Affiliate Partner Program
-- PostgreSQL 15+ / Supabase. Run after 20261225000014.
--
-- Dedicated Creator Partner program (separate from standard player referrals):
--   * Approved creators get a custom code (3-20 uppercase A-Z 0-9 _ -) that
--     they can update safely. Referred players bind permanently to
--     creator_user_id, never to the mutable code string.
--   * Every settled paid H2H or Tournament entry by a referred player credits
--     a flat 2% cash commission straight to the creator's Available Cash with
--     0x play-through. It is spendable or withdrawable 1:1 and feeds the
--     existing tax_year_affiliate_commissions / W-9 / 1099-NEC pipeline via
--     ledger type affiliate_commission.
--   * Cancelled / refunded / voided lobbies never pay. Self-referrals, matching
--     IP/device fingerprints, and overturned/cheater-forfeited matches are
--     blocked with a $0 record.
--   * Existing VIP, 10% platform fee, team payouts and RBAC are NOT changed.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1) Tables
-- ----------------------------------------------------------------------------

create table if not exists public.creator_partner_applications (
  id uuid primary key default gen_random_uuid(),
  applicant_user_id uuid not null references public.profiles (id) on delete cascade,
  username text not null,
  handles jsonb not null default '{}'::jsonb check (jsonb_typeof(handles) = 'object'),
  primary_link text not null,
  follower_count integer not null default 0 check (follower_count >= 0),
  requested_code text not null check (requested_code ~ '^[A-Z0-9_-]{3,20}$'),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  signup_ip inet,
  signup_device_hash text,
  submitted_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by uuid references public.profiles (id) on delete set null,
  reviewed_by_name text,
  review_note text,
  assigned_code text
);

create index if not exists creator_applications_status_idx
  on public.creator_partner_applications (status, submitted_at desc);
create index if not exists creator_applications_applicant_idx
  on public.creator_partner_applications (applicant_user_id, submitted_at desc);
create unique index if not exists creator_applications_one_pending_idx
  on public.creator_partner_applications (applicant_user_id)
  where status = 'pending';

create table if not exists public.creator_partners (
  user_id uuid primary key references public.profiles (id) on delete cascade,
  username text not null,
  code text not null unique check (code ~ '^[A-Z0-9_-]{3,20}$'),
  status text not null default 'active' check (status in ('active', 'paused')),
  handles jsonb not null default '{}'::jsonb check (jsonb_typeof(handles) = 'object'),
  primary_link text not null default '',
  follower_count integer not null default 0 check (follower_count >= 0),
  signup_ip inet,
  signup_device_hash text,
  approved_at timestamptz not null default now(),
  approved_by_name text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists creator_partners_status_idx on public.creator_partners (status);
create unique index if not exists creator_partners_code_upper_idx on public.creator_partners (upper(code));

create trigger creator_partners_updated_at
  before update on public.creator_partners
  for each row execute function public.set_updated_at();

create table if not exists public.creator_code_history (
  id uuid primary key default gen_random_uuid(),
  creator_user_id uuid not null references public.creator_partners (user_id) on delete cascade,
  old_code text not null,
  new_code text,
  redirected_to text,
  changed_by uuid references public.profiles (id) on delete set null,
  changed_by_name text,
  reason text not null default 'Creator code update',
  changed_at timestamptz not null default now()
);

create index if not exists creator_code_history_creator_idx
  on public.creator_code_history (creator_user_id, changed_at desc);
create index if not exists creator_code_history_old_code_idx
  on public.creator_code_history (upper(old_code));

create table if not exists public.creator_referrals (
  id uuid primary key default gen_random_uuid(),
  creator_user_id uuid not null references public.creator_partners (user_id) on delete cascade,
  referred_user_id uuid not null unique references public.profiles (id) on delete cascade,
  username text not null,
  code_at_signup text not null,
  signup_ip inet,
  device_fingerprint text,
  ip_flagged boolean not null default false,
  device_flagged boolean not null default false,
  self_referral_flagged boolean not null default false,
  paid_h2h integer not null default 0 check (paid_h2h >= 0),
  paid_tournaments integer not null default 0 check (paid_tournaments >= 0),
  commission_earned numeric(12, 2) not null default 0 check (commission_earned >= 0),
  joined_at timestamptz not null default now(),
  last_settled_at timestamptz,
  constraint creator_referrals_no_self check (referred_user_id <> creator_user_id)
);

create index if not exists creator_referrals_creator_idx
  on public.creator_referrals (creator_user_id, joined_at desc);

create table if not exists public.creator_commissions (
  id uuid primary key default gen_random_uuid(),
  creator_user_id uuid not null references public.creator_partners (user_id) on delete cascade,
  creator_code_at_settlement text not null,
  referred_user_id uuid not null references public.profiles (id) on delete cascade,
  referred_username text not null,
  source text not null check (source in ('h2h', 'tournament')),
  game text not null default '',
  match_id text not null default '',
  tournament_id text,
  reference text not null,
  base_amount numeric(12, 2) not null default 0 check (base_amount >= 0),
  commission_pct numeric(5, 2) not null default 2.0,
  amount numeric(12, 2) not null default 0 check (amount >= 0),
  bucket public.payout_bucket not null default 'available_cash',
  play_through integer not null default 0 check (play_through = 0),
  status text not null default 'credited' check (status in ('credited', 'blocked')),
  reason text,
  event_key text not null,
  ledger_transaction_id uuid references public.ledger_transactions (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint creator_commissions_blocked_zero check (status <> 'blocked' or amount = 0),
  constraint creator_commissions_cash_bucket check (bucket = 'available_cash')
);

create unique index if not exists creator_commissions_event_unique_idx
  on public.creator_commissions (referred_user_id, source, event_key);
create index if not exists creator_commissions_creator_idx
  on public.creator_commissions (creator_user_id, created_at desc);
create index if not exists creator_commissions_referred_idx
  on public.creator_commissions (referred_user_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 2) RLS + grants: read-only own rows for clients; every write goes via RPC.
-- ----------------------------------------------------------------------------
alter table public.creator_partner_applications enable row level security;
alter table public.creator_partners enable row level security;
alter table public.creator_code_history enable row level security;
alter table public.creator_referrals enable row level security;
alter table public.creator_commissions enable row level security;

drop policy if exists creator_applications_select on public.creator_partner_applications;
create policy creator_applications_select
  on public.creator_partner_applications for select to authenticated
  using (applicant_user_id = auth.uid() or public.has_permission('payouts.review'));

drop policy if exists creator_partners_select on public.creator_partners;
create policy creator_partners_select
  on public.creator_partners for select to authenticated
  using (user_id = auth.uid() or public.has_permission('payouts.review'));

drop policy if exists creator_code_history_select on public.creator_code_history;
create policy creator_code_history_select
  on public.creator_code_history for select to authenticated
  using (creator_user_id = auth.uid() or public.has_permission('payouts.review'));

drop policy if exists creator_referrals_select on public.creator_referrals;
create policy creator_referrals_select
  on public.creator_referrals for select to authenticated
  using (creator_user_id = auth.uid() or public.has_permission('payouts.review'));

drop policy if exists creator_commissions_select on public.creator_commissions;
create policy creator_commissions_select
  on public.creator_commissions for select to authenticated
  using (creator_user_id = auth.uid() or public.has_permission('payouts.review'));

revoke insert, update, delete on public.creator_partner_applications,
  public.creator_partners, public.creator_code_history, public.creator_referrals,
  public.creator_commissions from anon, authenticated;
grant select on public.creator_partner_applications, public.creator_partners,
  public.creator_code_history, public.creator_referrals, public.creator_commissions
  to authenticated;
grant all on public.creator_partner_applications, public.creator_partners,
  public.creator_code_history, public.creator_referrals, public.creator_commissions
  to service_role;

-- ----------------------------------------------------------------------------
-- 3) Internal helpers
-- ----------------------------------------------------------------------------

create or replace function public._creator_actor(p_uid uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when p_uid is null then jsonb_build_object('id', null, 'name', 'service_role', 'role', 'owner')
  else (
    select jsonb_build_object(
      'id', p.id,
      'name', coalesce(nullif(btrim(p.display_name), ''), p.username),
      'role', coalesce(
        case when p.staff_status = 'active' and p.role <> 'player' then p.role::text else 'player' end,
        'player'
      )
    )
    from public.profiles p where p.id = p_uid
  ) end;
$$;

create or replace function public._creator_audit(
  p_actor_id uuid,
  p_actor_name text,
  p_actor_role public.app_role,
  p_action text,
  p_target_table text,
  p_target_id text,
  p_summary text,
  p_reason text,
  p_before jsonb,
  p_after jsonb
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.staff_audit_logs (
    actor_id, actor_name, actor_role, action_type, target_table, target_id,
    summary, reason, before_state, after_state
  ) values (
    p_actor_id, p_actor_name, p_actor_role, p_action, p_target_table, p_target_id,
    p_summary, left(greatest(coalesce(nullif(btrim(p_reason), ''), 'Creator Affiliate Program action'), 'Creator Affiliate Program action'), 500),
    p_before, p_after
  );
end;
$$;

-- Code rules: uppercase A-Z 0-9 _ -, 3-20 chars, unique across creator codes,
-- active redirects, pending applications and standard referral codes, and free
-- of reserved or profane language (including simple leetspeak).
create or replace function public._creator_validate_code(
  p_code text,
  p_for_user uuid default null,
  p_application_id uuid default null,
  p_allow_unchanged boolean default false
) returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_norm text := upper(btrim(coalesce(p_code, '')));
  v_tokens text[];
  v_compact text;
  v_reserved text[] := array[
    'vanta','admin','administrator','staff','support','official','owner','moderator','mod',
    'system','root','login','signup','signin','refer','referral','referrals','play','wallet',
    'tournament','tournaments','h2h','match','matches','withdraw','withdrawals','deposit',
    'treasury','creator','creators','creatorpartner','affiliate','affiliates','partner',
    'partners','api','help','terms','privacy','rules','live','watch','chat','profile',
    'settings','billing','payment','payments','payout','payouts','tax','cpa','legal',
    'security','verify','verified','bot','service','team','vip','pro','gg','www','app',
    'mail','smtp','cdn','static','assets','img','images','free','bonus','promo','code'
  ];
  v_banned text[] := array[
    'fuck','fucks','fucked','fucker','fucking','shit','shits','shitty','bitch','bitches',
    'asshole','assholes','cunt','cunts','dick','dicks','pussy','whore','whores','slut',
    'sluts','nigger','niggers','nigga','niggas','faggot','faggots','retard','retards',
    'rape','raped','rapist','porn','porno','nazi','nazis','hitler','scam','scams','fraud',
    'kys','pedo','pedophile','molest','cock','cocks','twat','wank','wanker'
  ];
  v_fragments text[] := array[
    'fuck','shit','bitch','asshole','cunt','whore','nigger','nigga','faggot','retard',
    'rapist','porn','nazi','hitler','pedophile'
  ];
  v_frag text;
  v_own_code text;
begin
  if v_norm = '' then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm, 'error', 'Enter a creator code.');
  end if;
  if char_length(v_norm) < 3 or char_length(v_norm) > 20 then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'Creator codes must be 3–20 characters.');
  end if;
  if v_norm !~ '^[A-Z0-9_-]{3,20}$' then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'Use uppercase letters, numbers, underscores or dashes only.');
  end if;

  v_tokens := regexp_split_to_array(lower(v_norm), '[_-]+');
  v_compact := translate(lower(v_norm), '0134578', 'oieastb');

  if v_tokens && v_reserved
     or v_compact like 'vanta%'
     or v_compact in ('support', 'official', 'admin', 'administrator', 'moderator', 'creatorpartner')
  then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That code is reserved by VANTA. Choose a different creator code.');
  end if;

  if v_tokens && v_banned then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That code contains blocked language. Choose a clean creator code.');
  end if;
  foreach v_frag in array v_fragments loop
    if position(v_frag in v_compact) > 0 then
      return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
        'error', 'That code contains blocked language. Choose a clean creator code.');
    end if;
  end loop;

  -- Own current code: allowed only when staff is explicitly allowed to keep it.
  select upper(c.code) into v_own_code
  from public.creator_partners c
  where p_for_user is not null and c.user_id = p_for_user;
  if v_own_code = v_norm then
    if p_allow_unchanged then
      return jsonb_build_object('ok', true, 'available', true, 'normalized', v_norm, 'unchanged', true);
    end if;
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm, 'unchanged', true,
      'error', 'That is already your current creator code.');
  end if;

  if exists (
    select 1 from public.creator_partners c
    where upper(c.code) = v_norm
      and (p_for_user is null or c.user_id <> p_for_user)
  ) then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That creator code is already taken.');
  end if;

  if exists (
    select 1 from public.creator_code_history h
    where h.redirected_to is not null and upper(h.old_code) = v_norm
  ) then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That code is reserved as a redirect for an existing Creator Partner.');
  end if;

  if exists (
    select 1 from public.affiliate_accounts a
    where upper(a.referral_code) = v_norm
  ) then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That code is already in use as a standard player referral code.');
  end if;

  if exists (
    select 1 from public.creator_partner_applications a
    where a.status = 'pending'
      and upper(a.requested_code) = v_norm
      and (p_application_id is null or a.id <> p_application_id)
      and (p_for_user is null or a.applicant_user_id <> p_for_user)
  ) then
    return jsonb_build_object('ok', false, 'available', false, 'normalized', v_norm,
      'error', 'That code is already requested by another pending creator application.');
  end if;

  return jsonb_build_object('ok', true, 'available', true, 'normalized', v_norm);
end;
$$;

create or replace function public._creator_partner_json(p_user uuid)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select case when c.user_id is null then null else jsonb_build_object(
    'user_id', c.user_id,
    'username', c.username,
    'code', c.code,
    'status', c.status,
    'handles', c.handles,
    'primary_link', c.primary_link,
    'follower_count', c.follower_count,
    'approved_at', c.approved_at,
    'approved_by', coalesce(c.approved_by_name, 'VANTA Staff'),
    'code_history', coalesce((
      select jsonb_agg(jsonb_build_object(
        'code', h.old_code,
        'retired_at', h.changed_at,
        'changed_by', coalesce(h.changed_by_name, 'system'),
        'reason', h.reason,
        'redirected_to', h.redirected_to
      ) order by h.changed_at desc)
      from public.creator_code_history h where h.creator_user_id = c.user_id
    ), '[]'::jsonb)
  ) end
  from public.creator_partners c where c.user_id = p_user;
$$;

-- Resolve a typed code through active partner codes and redirect history.
create or replace function public._creator_resolve_code(p_code text)
returns public.creator_partners
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_partner public.creator_partners;
  v_next text;
  v_hops integer := 0;
begin
  select * into v_partner from public.creator_partners where upper(code) = v_code;
  if found then return v_partner; end if;
  loop
    v_hops := v_hops + 1;
    if v_hops > 5 then return null; end if;
    select upper(h.redirected_to) into v_next
    from public.creator_code_history h
    where h.redirected_to is not null and upper(h.old_code) = v_code
    order by h.changed_at desc
    limit 1;
    if v_next is null then return null; end if;
    select * into v_partner from public.creator_partners where upper(code) = v_next;
    if found then return v_partner; end if;
    v_code := v_next;
  end loop;
end;
$$;

create or replace function public.validate_creator_code(p_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then raise exception 'AUTH_REQUIRED'; end if;
  if not exists (select 1 from public.profiles where id = auth.uid()) then
    raise exception 'PROFILE_NOT_FOUND';
  end if;
  return public._creator_validate_code(p_code, auth.uid(), null, false);
end;
$$;

-- ----------------------------------------------------------------------------
-- 4) Player-facing RPCs: apply, portal, update own code, claim referral
-- ----------------------------------------------------------------------------

create or replace function public.apply_creator_partner(
  p_handles jsonb,
  p_primary_link text,
  p_follower_count integer,
  p_requested_code text,
  p_signup_ip inet default null,
  p_device_hash text default null
) returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_username text;
  v_handles jsonb := coalesce(p_handles, '{}'::jsonb);
  v_link text := btrim(coalesce(p_primary_link, ''));
  v_clean_link text;
  v_followers integer := coalesce(p_follower_count, 0);
  v_check jsonb;
  v_app public.creator_partner_applications;
  v_actor jsonb;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  select username into v_username from public.profiles where id = v_uid;
  if v_username is null then raise exception 'PROFILE_NOT_FOUND'; end if;
  if exists (select 1 from public.creator_partners where user_id = v_uid) then
    raise exception 'ALREADY_CREATOR: This account is already an approved Creator Partner.';
  end if;
  if exists (select 1 from public.creator_partner_applications where applicant_user_id = v_uid and status = 'pending') then
    raise exception 'APPLICATION_PENDING: Your Creator Partner application is already pending Owner/Manager review.';
  end if;
  if jsonb_typeof(v_handles) <> 'object' then
    raise exception 'INVALID_HANDLES: Social handles must be a JSON object.';
  end if;
  if btrim(coalesce(v_handles ->> 'twitch', '')) = ''
     and btrim(coalesce(v_handles ->> 'youtube', '')) = ''
     and btrim(coalesce(v_handles ->> 'tiktok', '')) = ''
     and btrim(coalesce(v_handles ->> 'kick', '')) = '' then
    raise exception 'HANDLES_REQUIRED: Add at least one Twitch, YouTube, TikTok or Kick handle.';
  end if;
  v_clean_link := regexp_replace(v_link, '^https?://', '', 'i');
  v_clean_link := regexp_replace(v_clean_link, '/+$', '');
  if v_clean_link = '' or v_clean_link ~ '\s'
     or v_clean_link !~* '^[a-z0-9.-]+\.[a-z]{2,}(/.*)?$' then
    raise exception 'INVALID_LINK: Enter a valid primary channel or content link.';
  end if;
  if v_followers < 0 then
    raise exception 'INVALID_FOLLOWERS: Enter a valid follower count.';
  end if;
  v_check := public._creator_validate_code(p_requested_code, v_uid, null, false);
  if not coalesce((v_check ->> 'ok')::boolean, false) then
    raise exception 'CODE_INVALID: %', coalesce(v_check ->> 'error', 'Choose an available creator code.');
  end if;

  insert into public.creator_partner_applications (
    applicant_user_id, username, handles, primary_link, follower_count, requested_code,
    status, signup_ip, signup_device_hash
  ) values (
    v_uid, v_username,
    jsonb_build_object(
      'twitch', left(btrim(coalesce(v_handles ->> 'twitch', '')), 60),
      'youtube', left(btrim(coalesce(v_handles ->> 'youtube', '')), 60),
      'tiktok', left(btrim(coalesce(v_handles ->> 'tiktok', '')), 60),
      'kick', left(btrim(coalesce(v_handles ->> 'kick', '')), 60)
    ),
    left(v_clean_link, 160), v_followers, upper(v_check ->> 'normalized'),
    'pending', p_signup_ip, left(p_device_hash, 128)
  ) returning * into v_app;

  v_actor := public._creator_actor(v_uid);
  perform public._creator_audit(
    v_uid, v_actor ->> 'name', 'player'::public.app_role,
    'creator.application.submit', 'creator_partner_applications', v_app.id::text,
    'Submitted Creator Partner application for code ' || v_app.requested_code || '.',
    'Creator Partner Program application submitted for Owner/Manager review.',
    null,
    jsonb_build_object('status', 'pending', 'requested_code', v_app.requested_code, 'submitted_at', v_app.submitted_at)
  );

  return jsonb_build_object(
    'ok', true,
    'id', v_app.id,
    'status', v_app.status,
    'requested_code', v_app.requested_code,
    'message', 'Application submitted for ' || v_app.requested_code || '. Owner/Manager review is pending in Staff Console.'
  );
end;
$$;

create or replace function public.get_my_creator_portal()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_partner jsonb;
  v_app jsonb;
  v_referrals jsonb := '[]'::jsonb;
  v_commissions jsonb := '[]'::jsonb;
  v_referred_count integer := 0;
  v_settled_count integer := 0;
  v_earned numeric := 0;
  v_volume numeric := 0;
  v_available numeric := 0;
  v_paid_out numeric := 0;
  v_blocked integer := 0;
begin
  if v_uid is null then raise exception 'AUTH_REQUIRED'; end if;
  v_partner := public._creator_partner_json(v_uid);

  select jsonb_build_object(
    'id', a.id,
    'applicant_user_id', a.applicant_user_id,
    'username', a.username,
    'handles', a.handles,
    'primary_link', a.primary_link,
    'follower_count', a.follower_count,
    'requested_code', a.requested_code,
    'status', a.status,
    'submitted_at', a.submitted_at,
    'reviewed_at', a.reviewed_at,
    'reviewed_by', a.reviewed_by_name,
    'review_note', a.review_note,
    'assigned_code', a.assigned_code
  ) into v_app
  from public.creator_partner_applications a
  where a.applicant_user_id = v_uid
  order by a.submitted_at desc
  limit 1;

  if v_partner is not null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', r.id,
      'creator_user_id', r.creator_user_id,
      'referred_user_id', r.referred_user_id,
      'username', r.username,
      'joined_at', r.joined_at,
      'code_at_signup', r.code_at_signup,
      'ip_flagged', r.ip_flagged,
      'device_flagged', r.device_flagged,
      'self_referral_flagged', r.self_referral_flagged,
      'paid_h2h', r.paid_h2h,
      'paid_tournaments', r.paid_tournaments,
      'commission_earned', r.commission_earned,
      'last_settled_at', r.last_settled_at
    ) order by r.joined_at desc), '[]'::jsonb)
    into v_referrals
    from public.creator_referrals r where r.creator_user_id = v_uid;
    v_referred_count := jsonb_array_length(v_referrals);

    select coalesce(jsonb_agg(x.obj order by x.created_at desc), '[]'::jsonb)
    into v_commissions
    from (
      select c.created_at, jsonb_build_object(
        'id', c.id,
        'creator_user_id', c.creator_user_id,
        'creator_code_at_settlement', c.creator_code_at_settlement,
        'referred_user_id', c.referred_user_id,
        'referred_username', c.referred_username,
        'source', c.source,
        'game', c.game,
        'match_id', c.match_id,
        'reference', c.reference,
        'base', c.base_amount,
        'amount', c.amount,
        'bucket', c.bucket,
        'play_through', c.play_through,
        'status', initcap(c.status),
        'reason', c.reason,
        'label', 'Creator 2% Match Commission • 0x Play-Through',
        'created_at', c.created_at,
        'event_key', c.event_key
      ) as obj
      from public.creator_commissions c
      where c.creator_user_id = v_uid
      order by c.created_at desc
      limit 100
    ) x;

    select
      count(*) filter (where c.status = 'credited'),
      coalesce(sum(c.amount) filter (where c.status = 'credited'), 0),
      coalesce(sum(c.base_amount) filter (where c.status = 'credited'), 0),
      count(*) filter (where c.status = 'blocked')
    into v_settled_count, v_earned, v_volume, v_blocked
    from public.creator_commissions c where c.creator_user_id = v_uid;

    select coalesce(available_balance, 0) into v_available from public.wallets where user_id = v_uid;
    select coalesce(sum(amount), 0) into v_paid_out
    from public.withdrawals where user_id = v_uid and status = 'paid';
  end if;

  return jsonb_build_object(
    'partner', v_partner,
    'application', v_app,
    'referrals', v_referrals,
    'commissions', v_commissions,
    'stats', jsonb_build_object(
      'total_referred_players', v_referred_count,
      'referred_matches_settled', v_settled_count,
      'total_commission_earned', round(v_earned, 2),
      'available_cash', round(v_available, 2),
      'total_paid_out', round(v_paid_out, 2),
      'total_volume', round(v_volume, 2),
      'blocked_count', v_blocked
    )
  );
end;
$$;

