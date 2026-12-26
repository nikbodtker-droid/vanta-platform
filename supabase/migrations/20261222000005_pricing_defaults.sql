-- Pricing defaults update:
--   * Tournament Platform Fee default 20% -> 10% (dynamic prize pools award 90% of entry fees)
--   * VIP Membership default $9.99/month -> $19.99/month
-- Existing rows still on the old defaults are updated; custom Owner values are preserved.

alter table public.platform_settings
  alter column tournament_fee_pct set default 10.0;

update public.platform_settings
  set tournament_fee_pct = 10.0
  where tournament_fee_pct = 20.0;

alter table public.monetization_settings
  alter column price_monthly set default 19.99;

update public.monetization_settings
  set price_monthly = 19.99
  where price_monthly = 9.99;
