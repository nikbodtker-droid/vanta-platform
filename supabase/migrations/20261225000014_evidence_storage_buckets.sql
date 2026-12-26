-- ============================================================================
-- VANTA Skill Arena — 20261225000014_evidence_storage_buckets.sql
--
-- Ensures the private AI Evidence Locker bucket used by the Python worker
-- (VISION_EVIDENCE_BUCKET, default 'vision-evidence') exists in fresh projects.
-- 20261225000006 added the staff storage.objects read policy for this bucket,
-- but the bucket row itself was never inserted.  The older 'match-evidence'
-- bucket (player chat proof uploads) is unchanged.
--
-- AI evidence rows in public.ai_evidence_artifacts carry purge_after
-- (default now() + 7 days) and purged_at; the worker's /vision/evidence/purge
-- tick deletes undisputed Storage objects after purge_after.  Only staff with
-- disputes.view can create signed read URLs; writes use the service role.
-- ============================================================================

insert into storage.buckets (id, name, public)
values ('vision-evidence', 'vision-evidence', false)
on conflict (id) do nothing;

-- Enforce the 7-day purge deadline at the database layer as well as in the
-- worker: every new AI evidence row gets purge_after = now() + 7 days, and any
-- legacy undisputed row with a null deadline is backfilled from created_at.
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'ai_evidence_artifacts' and column_name = 'purge_after'
  ) then
    execute 'alter table public.ai_evidence_artifacts alter column purge_after set default now() + interval ''7 days''';
    execute 'update public.ai_evidence_artifacts set purge_after = created_at + interval ''7 days'' where purge_after is null and purged_at is null';
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from information_schema.tables where table_schema = 'storage' and table_name = 'objects'
  ) then
    execute 'drop policy if exists vision_evidence_staff_read on storage.objects';
    execute 'create policy vision_evidence_staff_read on storage.objects for select to authenticated using (bucket_id in (''vision-evidence'', ''ai-evidence'') and public.has_permission(''disputes.view''))';
  end if;
end $$;
