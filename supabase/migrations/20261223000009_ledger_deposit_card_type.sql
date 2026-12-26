-- 20261223000009_ledger_deposit_card_type.sql
-- Adds a dedicated ledger type for pending card deposits so the authoritative
-- deposit RPC can record ACH and card holds without reusing another type.
alter type public.ledger_type add value if not exists 'deposit_card';
