// Part 8 verification: RunPod AI worker Wake/Sleep controller ($0 GPU idle cost).
//   * singleton ai_worker_controller row seeded with sleeping defaults
//   * RLS + grants: anon/authenticated have zero table access; service_role can read/update
//   * state/count constraints reject invalid observed states and negative active counts
//   * 2-minute cron entry point public.ai_worker_cron_tick() exists as SECURITY DEFINER,
//     is executable only by service_role, and safely no-ops without pg_net/Vault
//
// The wake/sleep state machine itself is unit-tested in tests/runpod-controller.test.mjs.
export async function runPart8Checks({ db, asUser, ok, expectError, OWNER, MANAGER, SUPPORT }) {
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const svc = (fn) => asUser('service_role', null, fn);

  // ---------- 1) Table + seeded singleton ----------
  const seeded = await svc(() => q1(`select * from public.ai_worker_controller where id = true`));
  ok(
    'ai_worker_controller has one seeded sleeping row with the expected columns',
    Boolean(seeded) &&
      seeded.provider === 'runpod' &&
      seeded.desired_state === 'sleeping' &&
      seeded.observed_state === 'sleeping' &&
      seeded.active_matches === 0 &&
      seeded.idle_since === null &&
      seeded.wake_requested_at === null &&
      'idle_since' in seeded &&
      'wake_source' in seeded &&
      'wake_match_id' in seeded &&
      'wake_tournament_id' in seeded &&
      'last_health_ok_at' in seeded &&
      'last_active_at' in seeded &&
      'last_checked_at' in seeded &&
      'last_error' in seeded,
    JSON.stringify(seeded),
  );
  const rowCount = await svc(() => q1(`select count(*)::int as n from public.ai_worker_controller`));
  ok('ai_worker_controller has a single-row check key', Number(rowCount?.n) === 1, JSON.stringify(rowCount));

  // ---------- 2) RLS + grants ----------
  const rls = await svc(() =>
    q1(`select relrowsecurity from pg_class where oid = 'public.ai_worker_controller'::regclass`),
  );
  ok('ai_worker_controller has Row Level Security enabled', rls?.relrowsecurity === true, JSON.stringify(rls));

  let policies = [];
  try {
    policies = await svc(() =>
      q(`select policyname from pg_policies where schemaname = 'public' and tablename = 'ai_worker_controller'`),
    );
  } catch {
    // pg_policies is not required for the check below; RLS with zero policies denies all.
  }
  ok('ai_worker_controller has no anon/authenticated policies', policies.length === 0, JSON.stringify(policies));

  await expectError(
    () => asUser('anon', null, () => db.query(`select * from public.ai_worker_controller`)),
    /permission denied/i,
    'anon cannot read ai_worker_controller directly',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select * from public.ai_worker_controller`)),
    /permission denied/i,
    'authenticated users (even the Owner) cannot read ai_worker_controller directly',
  );
  await expectError(
    () =>
      asUser('authenticated', OWNER, () =>
        db.query(`update public.ai_worker_controller set observed_state = 'awake' where id = true`),
      ),
    /permission denied/i,
    'authenticated users cannot update ai_worker_controller directly',
  );
  await expectError(
    () =>
      asUser('authenticated', OWNER, () =>
        db.query(`insert into public.ai_worker_controller (id, observed_state) values (false, 'awake')`),
      ),
    /permission denied/i,
    'authenticated users cannot insert ai_worker_controller rows',
  );

  const grants = await svc(() =>
    q(`select grantee, privilege_type from information_schema.role_table_grants
       where table_schema = 'public' and table_name = 'ai_worker_controller'`),
  );
  ok(
    'ai_worker_controller table privileges are service_role only',
    (grants || []).every((g) => g.grantee === 'service_role' || g.grantee === 'postgres') &&
      (grants || []).some((g) => g.grantee === 'service_role' && g.privilege_type === 'SELECT') &&
      (grants || []).some((g) => g.grantee === 'service_role' && g.privilege_type === 'UPDATE'),
    JSON.stringify(grants),
  );

  // ---------- 3) Service-role writes + constraints ----------
  const updated = await svc(() =>
    q1(`update public.ai_worker_controller
        set desired_state = 'awake', observed_state = 'waking', pod_status = 'STARTING',
            active_matches = 4, wake_requested_at = now(), wake_source = 'h2h', wake_match_id = 'match-test',
            idle_since = now(), last_error = null
        where id = true
        returning *`),
  );
  ok(
    'service_role can update the controller state (waking, active count, wake request)',
    updated?.desired_state === 'awake' &&
      updated?.observed_state === 'waking' &&
      updated?.pod_status === 'STARTING' &&
      Number(updated?.active_matches) === 4 &&
      updated?.wake_source === 'h2h' &&
      updated?.wake_match_id === 'match-test' &&
      updated?.wake_requested_at != null,
    JSON.stringify(updated),
  );

  await expectError(
    () => svc(() => db.query(`update public.ai_worker_controller set observed_state = 'flying' where id = true`)),
    /check constraint|violates check/i,
    'ai_worker_controller rejects invalid observed states',
  );
  await expectError(
    () => svc(() => db.query(`update public.ai_worker_controller set active_matches = -1 where id = true`)),
    /check constraint|violates check/i,
    'ai_worker_controller rejects a negative active match count',
  );
  await expectError(
    () => svc(() => db.query(`insert into public.ai_worker_controller (id, observed_state) values (false, 'awake')`)),
    /check constraint|violates check/i,
    'ai_worker_controller rejects a second singleton row',
  );

  // Restore the sleeping state so the seeded database is clean for later checks.
  await svc(() =>
    db.query(`update public.ai_worker_controller
              set desired_state = 'sleeping', observed_state = 'sleeping', pod_status = 'EXITED',
                  active_matches = 0, wake_requested_at = null, wake_source = null, wake_match_id = null,
                  wake_tournament_id = null, idle_since = null, last_error = null
              where id = true`),
  );

  // ---------- 4) 2-minute cron entry point ----------
  const fn = await svc(() =>
    q1(`select p.proname, p.prosecdef, pg_get_function_identity_arguments(p.oid) as args
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'ai_worker_cron_tick'`),
  );
  ok(
    'public.ai_worker_cron_tick() exists as a SECURITY DEFINER function',
    Boolean(fn) && fn.prosecdef === true && fn.args === '',
    JSON.stringify(fn),
  );

  const anonExec = await q1(`select has_function_privilege('anon', 'public.ai_worker_cron_tick()', 'execute') as ok`);
  const authExec = await q1(`select has_function_privilege('authenticated', 'public.ai_worker_cron_tick()', 'execute') as ok`);
  const svcExec = await q1(`select has_function_privilege('service_role', 'public.ai_worker_cron_tick()', 'execute') as ok`);
  ok(
    'ai_worker_cron_tick() execute privilege is service_role only',
    anonExec?.ok === false && authExec?.ok === false && svcExec?.ok === true,
    JSON.stringify({ anonExec, authExec, svcExec }),
  );

  await expectError(
    () => asUser('anon', null, () => db.query(`select public.ai_worker_cron_tick()`)),
    /permission denied/i,
    'anon cannot execute ai_worker_cron_tick()',
  );
  const noop = await svc(() => q1(`select public.ai_worker_cron_tick() as request_id`));
  ok(
    'ai_worker_cron_tick() safely returns NULL without pg_net / Vault secrets',
    noop?.request_id === null,
    JSON.stringify(noop),
  );

  // ---------- 5) Edge auto-seed helper ----------
  const seedFn = await svc(() =>
    q1(`select p.proname, p.prosecdef, pg_get_function_identity_arguments(p.oid) as args
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'ai_worker_ensure_cron_secrets'`),
  );
  ok(
    'public.ai_worker_ensure_cron_secrets(text, text) exists as SECURITY DEFINER',
    Boolean(seedFn) && seedFn.prosecdef === true && seedFn.args === 'p_url text, p_key text',
    JSON.stringify(seedFn),
  );
  const seedAnonExec = await q1(
    `select has_function_privilege('anon', 'public.ai_worker_ensure_cron_secrets(text, text)', 'execute') as ok`,
  );
  const seedAuthExec = await q1(
    `select has_function_privilege('authenticated', 'public.ai_worker_ensure_cron_secrets(text, text)', 'execute') as ok`,
  );
  const seedSvcExec = await q1(
    `select has_function_privilege('service_role', 'public.ai_worker_ensure_cron_secrets(text, text)', 'execute') as ok`,
  );
  ok(
    'ai_worker_ensure_cron_secrets execute privilege is service_role only',
    seedAnonExec?.ok === false && seedAuthExec?.ok === false && seedSvcExec?.ok === true,
    JSON.stringify({ seedAnonExec, seedAuthExec, seedSvcExec }),
  );
  await expectError(
    () => asUser('anon', null, () => db.query(`select public.ai_worker_ensure_cron_secrets('https://x', 'k')`)),
    /permission denied/i,
    'anon cannot call ai_worker_ensure_cron_secrets()',
  );
  const noVault = await svc(() =>
    q1(`select public.ai_worker_ensure_cron_secrets('https://example.test/functions/v1/runpod-controller', 'svc-key') as ok`),
  );
  ok(
    'ai_worker_ensure_cron_secrets() returns false when Vault is absent (safe no-op)',
    noVault?.ok === false,
    JSON.stringify(noVault),
  );
  const emptyArgs = await svc(() => q1(`select public.ai_worker_ensure_cron_secrets('', '') as ok`));
  ok('ai_worker_ensure_cron_secrets() rejects empty arguments', emptyArgs?.ok === false, JSON.stringify(emptyArgs));

  // ---------- 6) Staff Console tournament wake schedule mirror ----------
  const scheduleTable = await svc(() =>
    q1(`select to_regclass('public.tournament_wake_schedules')::text as name`),
  );
  ok('tournament_wake_schedules table exists', scheduleTable?.name === 'tournament_wake_schedules', JSON.stringify(scheduleTable));
  const scheduleRls = await svc(() =>
    q1(`select relrowsecurity from pg_class where oid = 'public.tournament_wake_schedules'::regclass`),
  );
  ok('tournament_wake_schedules has Row Level Security enabled', scheduleRls?.relrowsecurity === true, JSON.stringify(scheduleRls));
  await expectError(
    () => asUser('anon', null, () => db.query(`select * from public.tournament_wake_schedules`)),
    /permission denied/i,
    'anon cannot read tournament_wake_schedules directly',
  );
  await expectError(
    () => asUser('authenticated', OWNER, () => db.query(`select * from public.tournament_wake_schedules`)),
    /permission denied/i,
    'authenticated users cannot read tournament_wake_schedules directly',
  );
  const syncFn = await svc(() =>
    q1(`select p.proname, p.prosecdef, pg_get_function_identity_arguments(p.oid) as args
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'ai_tournament_schedule_sync'`),
  );
  ok(
    'public.ai_tournament_schedule_sync(text, timestamptz, text, integer) exists as SECURITY DEFINER',
    Boolean(syncFn) && syncFn.prosecdef === true && syncFn.args === 'p_tournament_id text, p_starts_at timestamp with time zone, p_status text, p_entrant_count integer',
    JSON.stringify(syncFn),
  );
  const syncAnon = await q1(
    `select has_function_privilege('anon', 'public.ai_tournament_schedule_sync(text, timestamptz, text, integer)', 'execute') as ok`,
  );
  const syncAuth = await q1(
    `select has_function_privilege('authenticated', 'public.ai_tournament_schedule_sync(text, timestamptz, text, integer)', 'execute') as ok`,
  );
  const syncSvc = await q1(
    `select has_function_privilege('service_role', 'public.ai_tournament_schedule_sync(text, timestamptz, text, integer)', 'execute') as ok`,
  );
  ok(
    'ai_tournament_schedule_sync execute privilege excludes anon and allows authenticated + service_role',
    syncAnon?.ok === false && syncAuth?.ok === true && syncSvc?.ok === true,
    JSON.stringify({ syncAnon, syncAuth, syncSvc }),
  );
  const synced = await svc(() =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'scheduled', 4) as ok`),
  );
  ok('ai_tournament_schedule_sync() upserts a Staff Console schedule row', synced?.ok === true, JSON.stringify(synced));
  const scheduleRow = await svc(() =>
    q1(`select tournament_id, status, entrant_count, launch_wake_pending,
               (expires_at > now()) as heartbeat_live
        from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'tournament_wake_schedules stores the staff schedule with a live heartbeat for the backend prewarm cron',
    scheduleRow?.tournament_id === 't_verify_staff' &&
      scheduleRow?.status === 'scheduled' &&
      Number(scheduleRow?.entrant_count) === 4 &&
      scheduleRow?.launch_wake_pending === false &&
      scheduleRow?.heartbeat_live === true,
    JSON.stringify(scheduleRow),
  );
  await expectError(
    () =>
      asUser('authenticated', SUPPORT, () =>
        db.query(`select public.ai_tournament_schedule_sync('t_verify_forbidden', '2027-01-01T00:00:00Z', 'scheduled', 2)`),
      ),
    /FORBIDDEN/i,
    'active Support staff cannot sync the tournament wake schedule',
  );
  const managerSync = await asUser('authenticated', MANAGER, () =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_manager', '2027-01-01T00:00:00Z', 'scheduled', 2) as ok`),
  );
  ok('active Manager staff can sync the tournament wake schedule', managerSync?.ok === true, JSON.stringify(managerSync));
  await svc(() => db.query(`delete from public.tournament_wake_schedules where tournament_id = 't_verify_manager'`));
  const liveSync = await svc(() =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'live', 4) as ok`),
  );
  const pendingRow = await svc(() =>
    q1(`select launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'syncing a scheduled Staff Console tournament to live sets launch_wake_pending for the backend launch wake',
    liveSync?.ok === true && pendingRow?.launch_wake_pending === true,
    JSON.stringify({ liveSync, pendingRow }),
  );
  const heartbeatSync = await svc(() =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'live', 4) as ok`),
  );
  const heartbeatRow = await svc(() =>
    q1(`select launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'a live heartbeat preserves launch_wake_pending until the backend consumes it',
    heartbeatSync?.ok === true && heartbeatRow?.launch_wake_pending === true,
    JSON.stringify({ heartbeatSync, heartbeatRow }),
  );
  const lateScheduled = await svc(() =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'scheduled', 4) as ok`),
  );
  const lateScheduledRow = await svc(() =>
    q1(`select status, launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'a delayed scheduled heartbeat cannot downgrade a live row or clear launch_wake_pending',
    lateScheduled?.ok === true &&
      lateScheduledRow?.status === 'live' &&
      lateScheduledRow?.launch_wake_pending === true,
    JSON.stringify({ lateScheduled, lateScheduledRow }),
  );
  await svc(() =>
    db.query(`update public.tournament_wake_schedules
              set expires_at = now() - interval '1 minute'
              where tournament_id = 't_verify_staff'`),
  );
  const staleLiveSync = await svc(() =>
    q1(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'live', 4) as ok`),
  );
  const staleLiveRow = await svc(() =>
    q1(`select launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'an expired live row does not resurrect a stale launch wake flag',
    staleLiveSync?.ok === true && staleLiveRow?.launch_wake_pending === false,
    JSON.stringify({ staleLiveSync, staleLiveRow }),
  );
  await svc(() => db.query(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'cancelled', 4)`));
  const cancelledRow = await svc(() =>
    q1(`select launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'syncing a cancelled Staff Console tournament clears launch_wake_pending',
    cancelledRow?.launch_wake_pending === false,
    JSON.stringify(cancelledRow),
  );
  await svc(() => db.query(`select public.ai_tournament_schedule_sync('t_verify_staff', '2027-01-01T00:00:00Z', 'scheduled', 4)`));
  const terminalRow = await svc(() =>
    q1(`select status, launch_wake_pending from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`),
  );
  ok(
    'a cancelled Staff Console row stays cancelled after a delayed scheduled heartbeat',
    terminalRow?.status === 'cancelled' && terminalRow?.launch_wake_pending === false,
    JSON.stringify(terminalRow),
  );
  await svc(() => db.query(`delete from public.tournament_wake_schedules where tournament_id = 't_verify_staff'`));
}
