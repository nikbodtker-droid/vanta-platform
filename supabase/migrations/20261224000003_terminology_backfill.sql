-- ============================================================================
-- Terminology backfill — rewrite legacy gambling-flavored text stored in rows
-- created before the skill-competition copy update (2026-12-24).
-- Text only: columns, enum values, references, permissions and functions keep
-- their existing names. Safe to re-run; every statement matches legacy literals.
-- ============================================================================

-- 1. Legacy format labels (matches trigger + create RPCs) --------------------
update public.matches
set format_name = case format_name
  when '1v1 Wager' then '1v1 Match'
  when '2v2 Wager' then '2v2 Match'
  when 'Wager' then 'Match'
  when 'wager' then 'Match'
end
where format_name in ('1v1 Wager', '2v2 Wager', 'Wager', 'wager');

update public.disputes
set format_name = case format_name
  when '1v1 Wager' then '1v1 Match'
  when '2v2 Wager' then '2v2 Match'
  when 'Wager' then 'Match'
  when 'wager' then 'Match'
end
where format_name in ('1v1 Wager', '2v2 Wager', 'Wager', 'wager');

-- 2. Ledger titles and details -----------------------------------------------
update public.ledger_transactions
set title = replace(replace(replace(replace(replace(replace(title,
      'Match winnings · ', 'Match prize · '),
      '2v2 team winnings · ', '2v2 team prize · '),
      '2v2 teammate winnings · ', '2v2 teammate prize · '),
      'Wager entry · ', 'Match entry · '),
      'Wager cancelled · ', 'Match cancelled · '),
      'Dispute award · prize payout', 'Dispute award · prize payment')
where title like 'Match winnings · %'
   or title like '2v2 team winnings · %'
   or title like '2v2 teammate winnings · %'
   or title like 'Wager entry · %'
   or title like 'Wager cancelled · %'
   or title = 'Dispute award · prize payout';

update public.ledger_transactions
set title = replace(replace(replace(title,
      ' · 1v1 Wager', ' · 1v1 Match'),
      ' · 2v2 Wager', ' · 2v2 Match'),
      ' · Wager', ' · Match')
where title like '% · 1v1 Wager'
   or title like '% · 2v2 Wager'
   or title like '% · Wager';

update public.ledger_transactions
set detail = replace(replace(replace(detail,
      'Escrowed stake for ', 'Escrowed entry fee for '),
      'Full stake returned to your wallet', 'Full entry fee returned to your wallet'),
      ' — referral payout', ' — referral commission')
where detail like 'Escrowed stake for %'
   or detail = 'Full stake returned to your wallet'
   or detail like '% — referral payout';

update public.ledger_transactions
set detail = replace(replace(replace(replace(detail,
      '1v1 Wager', '1v1 Match'),
      '2v2 Wager', '2v2 Match'),
      ' for Wager', ' for Match'),
      ' for wager', ' for Match')
where detail like 'Escrowed entry fee for %'
  and (detail like '%Wager%' or detail like '%wager%');

-- 3. Twitch stream-offline narration -----------------------------------------
update public.anti_cheat_flags
set detail = replace(detail, 'Automatic payout is frozen', 'Automatic prize release is frozen')
where detail like '%Automatic payout is frozen%';

update public.disputes
set reason = replace(reason, 'Automatic payout is frozen', 'Automatic prize release is frozen')
where reason like '%Automatic payout is frozen%';

update public.match_messages
set body = replace(body, 'automatic payout is frozen', 'automatic prize release is frozen')
where body like '%automatic payout is frozen%';

-- 4. Staff audit history (templated admin summaries) --------------------------
update public.staff_audit_logs
set summary = replace(replace(replace(replace(summary,
      'Cashback Payout Bucket', 'Cashback Reward Bucket'),
      'VIP Affiliate Payout Bucket', 'VIP Affiliate Reward Bucket'),
      'Standard Affiliate Payout Bucket', 'Standard Affiliate Reward Bucket'),
      'Payout split', 'Prize split')
where summary like '%Payout Bucket%'
   or summary like '%Payout split%';

update public.staff_audit_logs
set reason = replace(replace(replace(replace(replace(replace(reason,
      'Payout split', 'Prize split'),
      'payout split', 'prize split'),
      'Payouts above', 'Withdrawals above'),
      'payouts above', 'withdrawals above'),
      'high-dollar payouts', 'high-dollar withdrawals'),
      'high-value payouts', 'high-value withdrawals')
where reason like '%Payout split%'
   or reason like '%payout split%'
   or reason like '%ayouts above%'
   or reason like '%high-dollar payouts%'
   or reason like '%high-value payouts%';
