-- ============================================================================
-- 20261223000017_drop_legacy_compliance_bridge.sql
--
-- Remove the legacy client-callable record_compliance_action(text,text,bigint)
-- RPC. Geo approval/BLOCKED audit rows are now written only by trusted
-- service-role paths (geo-check Edge Function and the money-action RPCs via
-- assert_paid_action_allowed). Leaving the old RPC executable by authenticated
-- users allowed a client to append fabricated APPROVED compliance_action_logs
-- rows with arbitrary reference_id/amount_cents after any fresh check.
-- ============================================================================

revoke all on function public.record_compliance_action(text, text, bigint) from public, anon, authenticated;
drop function if exists public.record_compliance_action(text, text, bigint);
