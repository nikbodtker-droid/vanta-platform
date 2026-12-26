-- Parts 1–3 completion: full wallet ledger fields, W-9 summary mirror,
-- transaction_history canonical event names and 1x playthrough bucket aliases.

-- ----------------------------------------------------------------------------
-- 1. Wallet ledger columns + generated aliases
-- ----------------------------------------------------------------------------
alter table public.wallets
  add column if not exists total_deposits numeric(12, 2) not null default 0,
  add column if not exists total_deposits_current_year numeric(12, 2) not null default 0,
  add column if not exists total_entry_fees_paid numeric(12, 2) not null default 0,
  add column if not exists total_gross_winnings numeric(12, 2) not null default 0,
  add column if not exists w9_status text not null default 'not_required',
  add column if not exists w9_signed_at timestamptz,
  add column if not exists w9_signed_ip text,
  add column if not exists w9_legal_name text,
  add column if not exists w9_business_name text,
  add column if not exists w9_tax_classification text,
  add column if not exists w9_address text,
  add column if not exists w9_tin_last4 text;

alter table public.wallets
  drop constraint if exists wallets_w9_status_check;
alter table public.wallets
  add constraint wallets_w9_status_check
  check (w9_status in ('not_required', 'pending', 'verified'));

alter table public.wallets
  add column if not exists annual_net_winnings numeric(12, 2)
    generated always as (total_gross_winnings - total_entry_fees_paid) stored;

-- Requested bucket aliases. Existing columns remain the source of truth.
alter table public.wallets
  add column if not exists withdrawable_balance numeric(12, 2)
    generated always as (available_balance) stored;

alter table public.wallets
  add column if not exists referral_play_credits numeric(12, 2)
    generated always as (play_credits_balance) stored;

alter table public.wallets
  add column if not exists unplayed_deposit_balance numeric(12, 2) not null default 0;

-- ----------------------------------------------------------------------------
-- 2. W-9 detail columns + wallet mirror trigger
-- ----------------------------------------------------------------------------
alter table public.w9_records
  add column if not exists signed_at timestamptz,
  add column if not exists signer_ip text,
  add column if not exists business_name text,
  add column if not exists tax_classification text,
  add column if not exists verification_status text not null default 'verified';

create or replace function public.sync_wallet_w9_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.wallets
  set
    w9_status = case
      when new.verification_status = 'verified' then 'verified'
      when new.verification_status is null then 'pending'
      else 'pending'
    end,
    w9_signed_at = coalesce(new.signed_at, new.submitted_at),
    w9_signed_ip = new.signer_ip,
    w9_legal_name = new.legal_name,
    w9_business_name = case when new.entity_type = 'business' then coalesce(new.business_name, new.legal_name) else null end,
    w9_tax_classification = coalesce(new.tax_classification, new.entity_type),
    w9_address = new.address,
    w9_tin_last4 = btrim(new.tin_last4)
  where user_id = new.user_id;
  return new;
end;
$$;

drop trigger if exists w9_records_sync_wallet on public.w9_records;
create trigger w9_records_sync_wallet
  after insert or update on public.w9_records
  for each row execute function public.sync_wallet_w9_fields();

-- Backfill wallet W-9 summaries from existing records.
update public.wallets w
set
  w9_status = case when coalesce(r.verification_status, 'verified') = 'verified' then 'verified' else 'pending' end,
  w9_signed_at = coalesce(r.signed_at, r.submitted_at),
  w9_signed_ip = r.signer_ip,
  w9_legal_name = r.legal_name,
  w9_business_name = case when r.entity_type = 'business' then coalesce(r.business_name, r.legal_name) else null end,
  w9_tax_classification = coalesce(r.tax_classification, r.entity_type),
  w9_address = r.address,
  w9_tin_last4 = btrim(r.tin_last4)
from (
  select distinct on (user_id) *
  from public.w9_records
  order by user_id, tax_year desc, submitted_at desc
) r
where r.user_id = w.user_id;

-- ----------------------------------------------------------------------------
-- 3. Lifetime / current-year ledger totals tracked from posted ledger rows
-- ----------------------------------------------------------------------------
create or replace function public.apply_wallet_ledger_totals()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_amount numeric(12, 2) := abs(coalesce(new.amount, 0));
  v_year integer := extract(year from coalesce(new.posted_at, new.created_at, now()))::integer;
  v_same_year boolean := v_year = extract(year from now())::integer;
begin
  if new.user_id is null or new.status <> 'posted' then
    return new;
  end if;
  if tg_op = 'UPDATE' and old.status <> 'pending' then
    return new;
  end if;
  if new.status = 'posted' then
    if new.type::text in ('deposit_gocardless', 'deposit_card') then
      update public.wallets
      set
        total_deposits = total_deposits + v_amount,
        total_deposits_current_year = total_deposits_current_year + case when v_same_year then v_amount else 0 end
      where user_id = new.user_id;
    elsif new.type::text = 'entry_lock' then
      update public.wallets
      set total_entry_fees_paid = total_entry_fees_paid + v_amount
      where user_id = new.user_id;
    elsif new.type::text = 'prize_payout' then
      update public.wallets
      set total_gross_winnings = total_gross_winnings + v_amount
      where user_id = new.user_id;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists ledger_transactions_wallet_totals on public.ledger_transactions;
create trigger ledger_transactions_wallet_totals
  after insert or update of status on public.ledger_transactions
  for each row
  when (new.status = 'posted')
  execute function public.apply_wallet_ledger_totals();

-- Backfill totals from existing posted ledger history.
update public.wallets w
set
  total_deposits = coalesce(d.all_time, 0),
  total_deposits_current_year = coalesce(d.this_year, 0),
  total_entry_fees_paid = coalesce(f.fees, 0),
  total_gross_winnings = coalesce(g.winnings, 0)
from public.wallets base
left join (
  select
    user_id,
    sum(abs(amount)) as all_time,
    sum(case when extract(year from coalesce(posted_at, created_at)) = extract(year from now()) then abs(amount) else 0 end) as this_year
  from public.ledger_transactions
  where status = 'posted' and type::text in ('deposit_gocardless', 'deposit_card')
  group by user_id
) d on d.user_id = base.user_id
left join (
  select user_id, sum(abs(amount)) as fees
  from public.ledger_transactions
  where status = 'posted' and type::text = 'entry_lock'
  group by user_id
) f on f.user_id = base.user_id
left join (
  select user_id, sum(abs(amount)) as winnings
  from public.ledger_transactions
  where status = 'posted' and type::text = 'prize_payout'
  group by user_id
) g on g.user_id = base.user_id
where base.user_id = w.user_id;

-- ----------------------------------------------------------------------------
-- 4. transaction_history canonical event view
-- ----------------------------------------------------------------------------
create or replace view public.transaction_history
with (security_invoker = true) as
select
  l.id,
  l.user_id,
  case l.type::text
    when 'deposit_gocardless' then 'deposit'
    when 'deposit_card' then 'deposit'
    when 'ach_fee' then 'processor_fee'
    when 'entry_lock' then 'match_entry'
    when 'prize_payout' then 'match_win'
    when 'platform_fee' then 'platform_fee'
    when 'withdrawal_request' then 'withdrawal'
    when 'withdrawal_payout' then 'withdrawal'
    else l.type::text
  end as event_type,
  l.type,
  l.amount,
  l.status,
  l.reference,
  l.title,
  l.detail,
  l.metadata,
  l.created_at,
  l.posted_at
from public.ledger_transactions l;

grant select on public.transaction_history to authenticated;

-- Ensure existing users have a wallet row with the new defaults.
insert into public.wallets (user_id)
select id from public.profiles
on conflict (user_id) do nothing;
