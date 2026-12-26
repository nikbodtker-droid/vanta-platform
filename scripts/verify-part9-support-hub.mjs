// Part 9 verification: Unified Support & Live Chat Hub + staff-only dispute cards.
//   * triggers auto-create one active case + staff-only card + admin flag + support
//     thread on DISPUTED, Call Admin, and dispute case inserts (idempotent)
//   * staff cards are RLS-hidden from players (0 rows) and visible to Support/Manager/HR/Owner
//   * players can never INSERT/UPDATE/DELETE staff cards
//   * internal ticket notes are hidden from the ticket owner; two-way replies work
//   * submit_support_ticket + active dedupe index collapse duplicate tickets per match/room
//   * [ADMIN] staff replies work in flagged/disputed rooms for support staff (incl. HR)
//   * resolve_support_item validates tags, sets resolution metadata, writes audit log,
//     closes duplicate open tickets, and credits Support Coverage metrics.
export async function runPart9Checks({ db, asUser, ok, expectError, OWNER, MANAGER, SUPPORT, P1, P2 }) {
  const HR = '66666666-6666-4666-8666-666666666666';
  const P3 = '33333333-3333-4333-8333-333333333333';
  const svc = (fn) => asUser('service_role', null, fn);
  const q = async (sql, params = []) => (await db.query(sql, params)).rows;
  const q1 = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const j = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  const room = (id) => `h2h:${id}`;
  const M_DISPUTED = 'bbbbbbb1-0000-4000-8000-000000000101';
  const M_CALL = 'bbbbbbb1-0000-4000-8000-000000000102';
  const M_TICKET = 'bbbbbbb1-0000-4000-8000-000000000103';

  // ---------- 1) Seed profiles + three fresh H2H matches ----------
  const gameId = (await svc(() => q1(`select id from public.games_config order by id limit 1`)))?.id;
  ok('a seeded game exists for support hub fixtures', Boolean(gameId));
  if (!gameId) return;

  // New auth user (top-level superuser; service_role has no auth schema grant in the harness).
  await db.query(`insert into auth.users (id, email) values ($1, $2) on conflict (id) do nothing`, [
    P3,
    'outsider.p9@test.dev',
  ]);
  await svc(async () => {
    for (const [id, username, role] of [
      [OWNER, 'OwnerHub', 'owner'],
      [MANAGER, 'ManagerHub', 'manager'],
      [SUPPORT, 'SupportHub', 'support'],
      [HR, 'HrHub', 'hr'],
      [P1, 'PlayerHubA', 'player'],
      [P2, 'PlayerHubB', 'player'],
      [P3, 'OutsiderHub', 'player'],
    ]) {
      await db.query(
        `insert into public.profiles (id, username, role, staff_status)
         values ($1, $2, $3::public.app_role, 'active')
         on conflict (id) do update set role = excluded.role, staff_status = 'active', username = excluded.username`,
        [id, username, role],
      );
    }
    for (const id of [M_DISPUTED, M_CALL, M_TICKET]) {
      await db.query(`delete from public.matches where id = $1`, [id]);
      await db.query(
        `insert into public.matches
           (id, game_id, format_name, status, entry_fee, player_a, player_b,
            player_a_score, player_b_score, score_reported_by)
         values ($1, $2, '1v1 Kill Race', 'live', 10, $3, $4, 10, 12, $3)`,
        [id, gameId, P1, P2],
      );
    }
  });

  // ---------- 2) DISPUTED status auto-creates case + card + flag + ticket ----------
  await svc(() => db.query(`update public.matches set status = 'disputed' where id = $1`, [M_DISPUTED]));

  const case1 = await svc(() =>
    q1(
      `select * from public.dispute_cases
       where h2h_match_id = $1 and status in ('open','under_review','escalated')
       order by created_at desc limit 1`,
      [M_DISPUTED],
    ),
  );
  ok('a match entering DISPUTED auto-creates one active dispute case', Boolean(case1?.id), JSON.stringify(case1));

  const cards1 = await svc(() => q(`select * from public.match_dispute_staff_cards where room_key = $1`, [room(M_DISPUTED)]));
  ok(
    'a DISPUTED match gets exactly one staff-only dispute link card bound to the case',
    cards1.length === 1 && cards1[0].dispute_case_id === case1?.id && cards1[0].match_id === M_DISPUTED,
    JSON.stringify(cards1),
  );
  ok(
    'the staff-only card records a source and conflict reason',
    Boolean(cards1[0]?.source) &&
      ['match_disputed', 'score_conflict', 'call_admin'].includes(cards1[0]?.source) &&
      String(cards1[0]?.conflict_reason || '').length >= 3,
    JSON.stringify(cards1[0]),
  );

  const flags1 = await svc(() => q(`select * from public.match_chat_admin_flags where room_key = $1 and resolved_at is null`, [room(M_DISPUTED)]));
  ok(
    'exactly one active admin flag exists for the room and links to the dispute case',
    flags1.length === 1 && flags1[0].dispute_case_id === case1?.id,
    JSON.stringify(flags1),
  );

  const tickets1 = await svc(() =>
    q(
      `select * from public.support_tickets
       where status = 'open' and dedupe_key = $1`,
      [`match:${M_DISPUTED}`],
    ),
  );
  ok(
    'a deduped match support thread is auto-created and linked to the case',
    tickets1.length === 1 &&
      tickets1[0].dispute_case_id === case1?.id &&
      tickets1[0].match_id === M_DISPUTED &&
      tickets1[0].room_key === room(M_DISPUTED),
    JSON.stringify(tickets1),
  );

  const cardMsg1 = await svc(() =>
    q(
      `select * from public.support_ticket_messages
       where ticket_id = $1 and is_internal = true and body like '%' || $2 || '%'`,
      [tickets1[0]?.id, case1?.id],
    ),
  );
  ok(
    'the support thread contains an internal staff-only card message with the Dispute Case ID',
    cardMsg1.length === 1 && cardMsg1[0].sender_role === 'system',
    JSON.stringify(cardMsg1),
  );

  // Repeated disputed update / repeated triggers must not duplicate anything.
  await svc(() => db.query(`update public.matches set status = 'disputed' where id = $1`, [M_DISPUTED]));
  const countsAfter = await svc(async () => ({
    cases: Number((await q1(`select count(*)::int as n from public.dispute_cases where h2h_match_id = $1 and status in ('open','under_review','escalated')`, [M_DISPUTED]))?.n),
    cards: Number((await q1(`select count(*)::int as n from public.match_dispute_staff_cards where room_key = $1`, [room(M_DISPUTED)]))?.n),
    flags: Number((await q1(`select count(*)::int as n from public.match_chat_admin_flags where room_key = $1 and resolved_at is null`, [room(M_DISPUTED)]))?.n),
    tickets: Number((await q1(`select count(*)::int as n from public.support_tickets where status = 'open' and dedupe_key = $1`, [`match:${M_DISPUTED}`]))?.n),
    internalMsgs: Number((await q1(`select count(*)::int as n from public.support_ticket_messages where is_internal = true and body like '%' || $1 || '%'`, [case1?.id]))?.n),
  }));
  ok(
    'repeated DISPUTED updates are idempotent (no duplicate case, card, flag, ticket or card message)',
    countsAfter.cases === 1 && countsAfter.cards === 1 && countsAfter.flags === 1 && countsAfter.tickets === 1 && countsAfter.internalMsgs === 1,
    JSON.stringify(countsAfter),
  );

  // ---------- 3) Strict card RLS: players never see cards; staff do ----------
  const cardId = cards1[0]?.id;
  const playerCards = async (uid) =>
    asUser('authenticated', uid, async () =>
      Number((await q1(`select count(*)::int as n from public.match_dispute_staff_cards where room_key = $1`, [room(M_DISPUTED)]))?.n),
    );
  ok('player A in the match room sees zero staff-only dispute cards', (await playerCards(P1)) === 0);
  ok('player B in the match room sees zero staff-only dispute cards', (await playerCards(P2)) === 0);

  for (const [label, uid] of [
    ['Support', SUPPORT],
    ['Manager', MANAGER],
    ['HR', HR],
    ['Owner', OWNER],
  ]) {
    const visible = await asUser('authenticated', uid, async () =>
      q(`select dispute_case_id, conflict_reason from public.match_dispute_staff_cards where room_key = $1`, [room(M_DISPUTED)]),
    );
    ok(
      `${label} staff can read the staff-only dispute card (case id + conflict reason)`,
      visible.length === 1 && visible[0].dispute_case_id === case1?.id && String(visible[0].conflict_reason || '').length >= 3,
      JSON.stringify(visible),
    );
  }

  await expectError(
    () =>
      asUser('authenticated', SUPPORT, () =>
        db.query(
          `insert into public.match_dispute_staff_cards (room_key, match_id, dispute_case_id, source, conflict_reason)
           values ($1, $2, $3, 'call_admin', 'Forged staff card')`,
          [room(M_DISPUTED), M_DISPUTED, case1?.id],
        ),
      ),
    /permission denied|row-level security/i,
    'even Support staff cannot INSERT staff cards directly (server-side/trigger writes only)',
  );
  await expectError(
    () =>
      asUser('authenticated', OWNER, () =>
        db.query(`update public.match_dispute_staff_cards set conflict_reason = 'Tampered' where id = $1`, [cardId]),
      ),
    /permission denied|row-level security/i,
    'even the Owner cannot UPDATE a staff card directly',
  );
  await expectError(
    () => asUser('anon', null, () => db.query(`select * from public.match_dispute_staff_cards`)),
    /permission denied/i,
    'anon cannot read staff-only dispute cards',
  );

  // ---------- 4) Ticket thread RLS + two-way replies ----------
  const ticketId = tickets1[0]?.id;
  const p1View = await asUser('authenticated', P1, async () => ({
    msgs: await q(`select * from public.support_ticket_messages where ticket_id = $1`, [ticketId]),
    ticket: await q1(`select id, player_id from public.support_tickets where id = $1`, [ticketId]),
  }));
  ok(
    'ticket owner can see their open ticket but NOT the internal staff-only card message',
    p1View.ticket?.id === ticketId && p1View.msgs.length === 0,
    JSON.stringify(p1View),
  );

  const staffView = await asUser('authenticated', SUPPORT, async () =>
    q(`select * from public.support_ticket_messages where ticket_id = $1 and is_internal = true`, [ticketId]),
  );
  ok('Support staff can read the internal staff-only card message', staffView.length >= 1, `count=${staffView.length}`);

  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.support_ticket_reply($1, 'Sneaky note', true)`, [ticketId])),
    /FORBIDDEN/i,
    'a player cannot post an internal note on their own ticket',
  );

  const playerReply = await asUser('authenticated', P1, async () =>
    q1(`select * from public.support_ticket_reply($1, $2, false)`, [ticketId, 'Our score screenshots do not match.']),
  );
  ok(
    'ticket owner can send a two-way reply as player',
    playerReply?.sender_role === 'player' && playerReply?.is_internal === false && playerReply?.ticket_id === ticketId,
    JSON.stringify(playerReply),
  );

  const hrReply = await asUser('authenticated', HR, async () =>
    q1(`select * from public.support_ticket_reply($1, $2, false)`, [ticketId, 'HR support is reviewing this dispute now.']),
  );
  ok(
    'HR can reply to the player in the ticket thread as staff',
    hrReply?.sender_role === 'staff' && hrReply?.is_internal === false && hrReply?.sender_id === HR,
    JSON.stringify(hrReply),
  );

  const internalNote = await asUser('authenticated', SUPPORT, async () =>
    q1(`select * from public.support_ticket_reply($1, $2, true)`, [ticketId, 'Internal: linked case looks like a duplicate score.']),
  );
  ok(
    'Support can add an internal staff-only note to the thread',
    internalNote?.sender_role === 'staff' && internalNote?.is_internal === true,
    JSON.stringify(internalNote),
  );

  const p1Visible = await asUser('authenticated', P1, async () =>
    q(`select body, is_internal from public.support_ticket_messages where ticket_id = $1 order by created_at asc`, [ticketId]),
  );
  ok(
    'ticket owner sees player + staff replies but zero internal notes',
    p1Visible.length === 2 &&
      p1Visible.every((m) => m.is_internal === false) &&
      p1Visible.some((m) => m.body.startsWith('Our score')) &&
      p1Visible.some((m) => m.body.startsWith('HR support')),
    JSON.stringify(p1Visible),
  );

  await expectError(
    () => asUser('anon', null, () => db.query(`select public.support_ticket_reply($1, 'Anon reply', false)`, [ticketId])),
    /permission denied|AUTH_REQUIRED/i,
    'anon cannot call support_ticket_reply',
  );

  // ---------- 5) [ADMIN] staff replies in flagged/disputed private match chat ----------
  const adminPost = await asUser('authenticated', SUPPORT, async () =>
    q1(`select * from public.send_match_chat_staff_reply($1, $2)`, [room(M_DISPUTED), 'Admin here — we are checking the score now.']),
  );
  ok(
    'Support posts a [ADMIN] reply inside the disputed private match chat',
    adminPost?.sender_role === 'admin' && adminPost?.sender_name === 'SupportHub' && adminPost?.room_key === room(M_DISPUTED),
    JSON.stringify(adminPost),
  );

  const hrPost = await asUser('authenticated', HR, async () =>
    q1(`select * from public.send_match_chat_staff_reply($1, $2)`, [room(M_DISPUTED), 'HR is joining this case.']),
  );
  ok('HR can post a [ADMIN] reply inside the flagged/disputed match chat', hrPost?.sender_role === 'admin', JSON.stringify(hrPost));

  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.send_match_chat_staff_reply($1, 'Fake admin')`, [room(M_DISPUTED)])),
    /FORBIDDEN/i,
    'a player cannot call the staff [ADMIN] reply RPC',
  );

  const hrRoomMsgs = await asUser('authenticated', HR, async () =>
    q(`select sender_role, body from public.match_chat_messages where room_key = $1`, [room(M_DISPUTED)]),
  );
  ok(
    'HR (tickets.manage, no chat.moderate) can SELECT messages of a flagged/disputed match room',
    hrRoomMsgs.some((m) => m.sender_role === 'admin' && m.body.startsWith('Admin here')),
    `count=${hrRoomMsgs.length}`,
  );

  // ---------- 6) resolve_support_item: tags, metrics, audit, duplicate close ----------
  const flagId = flags1[0]?.id;
  const supportBefore = await svc(() => q1(`select tickets_resolved, avg_resolution_mins from public.profiles where id = $1`, [SUPPORT]));
  const hrBefore = await svc(() => q1(`select tickets_resolved from public.profiles where id = $1`, [HR]));

  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.resolve_support_item('match_flag', $1, 'Not A Real Tag', null)`, [flagId])),
    /INVALID_RESOLUTION_TAG/i,
    'resolve_support_item rejects tags outside the 5 structured resolution tags',
  );
  await expectError(
    () => asUser('authenticated', P1, () => db.query(`select public.resolve_support_item('match_flag', $1, 'Other', null)`, [flagId])),
    /FORBIDDEN/i,
    'a player cannot call resolve_support_item',
  );

  const resolvedFlagRes = await asUser('authenticated', SUPPORT, async () =>
    j((await q1(`select public.resolve_support_item('match_flag', $1, $2, $3) as res`, [flagId, 'Escalated to AI Dispute', 'Linked to the AI dispute case.']))?.res),
  );
  ok(
    'Support resolves the match flag with the Escalated to AI Dispute tag',
    resolvedFlagRes?.ok === true && resolvedFlagRes?.resolution_tag === 'Escalated to AI Dispute',
    JSON.stringify(resolvedFlagRes),
  );

  const flagAfter = await svc(() => q1(`select * from public.match_chat_admin_flags where id = $1`, [flagId]));
  ok(
    'resolved flag stores tag, optional note, resolver and timestamp',
    Boolean(flagAfter?.resolved_at) &&
      flagAfter?.resolution_tag === 'Escalated to AI Dispute' &&
      flagAfter?.resolution_note === 'Linked to the AI dispute case.' &&
      flagAfter?.resolved_by === SUPPORT &&
      flagAfter?.resolved_by_name === 'SupportHub',
    JSON.stringify(flagAfter),
  );

  const roomSys = await svc(() =>
    q1(
      `select body from public.match_chat_messages
       where room_key = $1 and sender_role = 'system' and body like '%resolved the support request%'
       order by created_at desc limit 1`,
      [room(M_DISPUTED)],
    ),
  );
  ok(
    'resolving a match flag posts a system message in the match room',
    String(roomSys?.body || '').includes('Escalated to AI Dispute'),
    JSON.stringify(roomSys),
  );

  const auditFlag = await svc(() => q1(`select * from public.staff_audit_logs where target_table = 'match_chat_admin_flags' and target_id = $1`, [String(flagId)]));
  ok(
    'resolving a match flag writes a staff audit log with the tag and case link',
    auditFlag?.action_type === 'support.resolve' &&
      auditFlag?.actor_id === SUPPORT &&
      auditFlag?.reason === 'Linked to the AI dispute case.',
    JSON.stringify(auditFlag),
  );

  const supportAfterFlag = await svc(() => q1(`select tickets_resolved, avg_resolution_mins from public.profiles where id = $1`, [SUPPORT]));
  ok(
    'resolving a flag credits Support Coverage metrics (tickets_resolved + avg_resolution_mins)',
    Number(supportAfterFlag?.tickets_resolved) === Number(supportBefore?.tickets_resolved) + 1 &&
      Number(supportAfterFlag?.avg_resolution_mins) >= 1,
    JSON.stringify({ before: supportBefore, after: supportAfterFlag }),
  );

  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.resolve_support_item('match_flag', $1, 'Other', null)`, [flagId])),
    /ALREADY_RESOLVED/i,
    'a resolved match flag cannot be resolved twice',
  );

  const resolvedTicketRes = await asUser('authenticated', HR, async () =>
    j((await q1(`select public.resolve_support_item('ticket', $1, $2, $3) as res`, [ticketId, 'Deposit / Wallet Resolved', 'Wallet correction applied.']))?.res),
  );
  ok(
    'HR resolves the ticket with a structured resolution tag',
    resolvedTicketRes?.ok === true && resolvedTicketRes?.resolution_tag === 'Deposit / Wallet Resolved',
    JSON.stringify(resolvedTicketRes),
  );

  const ticketAfter = await svc(() => q1(`select * from public.support_tickets where id = $1`, [ticketId]));
  ok(
    'resolved ticket stores status, tag, resolver and timestamp',
    ticketAfter?.status === 'resolved' &&
      ticketAfter?.resolution_tag === 'Deposit / Wallet Resolved' &&
      ticketAfter?.resolved_by === HR &&
      Boolean(ticketAfter?.resolved_at),
    JSON.stringify(ticketAfter),
  );

  const hrNotes = await asUser('authenticated', HR, async () =>
    q(`select body, is_internal, sender_role from public.support_ticket_messages where ticket_id = $1 order by created_at asc`, [ticketId]),
  );
  const hrNoteRows = hrNotes.filter((m) => m.is_internal === true);
  ok(
    'resolution appends a player-visible resolution system line and a staff-only internal note',
    hrNotes.some((m) => m.sender_role === 'system' && m.body.includes('Marked resolved — Deposit / Wallet Resolved')) &&
      hrNoteRows.some((m) => m.body.includes('Wallet correction applied.')),
    JSON.stringify(hrNotes),
  );

  const p1AfterResolve = await asUser('authenticated', P1, async () =>
    q(`select body, is_internal from public.support_ticket_messages where ticket_id = $1`, [ticketId]),
  );
  ok(
    'the ticket owner still cannot read the internal resolution note after closing',
    p1AfterResolve.length > 0 && p1AfterResolve.every((m) => m.is_internal === false) && !p1AfterResolve.some((m) => m.body.includes('Wallet correction applied.')),
    JSON.stringify(p1AfterResolve),
  );

  const hrAfter = await svc(() => q1(`select tickets_resolved from public.profiles where id = $1`, [HR]));
  const auditTicket = await svc(() => q1(`select * from public.staff_audit_logs where target_table = 'support_tickets' and target_id = $1 order by created_at desc limit 1`, [String(ticketId)]));
  ok(
    'resolving a ticket via HR updates HR Support Coverage metrics and audit log',
    Number(hrAfter?.tickets_resolved) === Number(hrBefore?.tickets_resolved) + 1 &&
      auditTicket?.action_type === 'ticket.resolve' &&
      auditTicket?.actor_id === HR,
    JSON.stringify({ before: hrBefore, after: hrAfter, audit: auditTicket }),
  );

  await expectError(
    () => asUser('authenticated', HR, () => db.query(`select public.resolve_support_item('ticket', $1, 'Other', null)`, [ticketId])),
    /ALREADY_RESOLVED/i,
    'a resolved ticket cannot be resolved twice',
  );

  // ---------- 7) Call Admin dedupe: repeated requests reuse one case/card/thread ----------
  await asUser('authenticated', P1, () => db.query(`select public.flag_match_chat_for_admin($1, $2)`, [room(M_CALL), 'Opponent is stalling the match.']));
  await asUser('authenticated', P1, () => db.query(`select public.flag_match_chat_for_admin($1, $2)`, [room(M_CALL), 'Calling admin again.']));
  await asUser('authenticated', P2, () => db.query(`select public.flag_match_chat_for_admin($1, $2)`, [room(M_CALL), 'Opponent won’t report.']));

  const callState = await svc(async () => ({
    cases: Number((await q1(`select count(*)::int as n from public.dispute_cases where h2h_match_id = $1 and status in ('open','under_review','escalated')`, [M_CALL]))?.n),
    cards: Number((await q1(`select count(*)::int as n from public.match_dispute_staff_cards where room_key = $1`, [room(M_CALL)]))?.n),
    flags: Number((await q1(`select count(*)::int as n from public.match_chat_admin_flags where room_key = $1 and resolved_at is null`, [room(M_CALL)]))?.n),
    tickets: Number((await q1(`select count(*)::int as n from public.support_tickets where status = 'open' and dedupe_key = $1`, [`match:${M_CALL}`]))?.n),
    caseRow: await q1(`select * from public.dispute_cases where h2h_match_id = $1 and status in ('open','under_review','escalated') order by created_at desc limit 1`, [M_CALL]),
    cardRow: await q1(`select * from public.match_dispute_staff_cards where room_key = $1`, [room(M_CALL)]),
    ticketRow: await q1(`select * from public.support_tickets where status = 'open' and dedupe_key = $1`, [`match:${M_CALL}`]),
  }));
  ok(
    'repeated Call Admin requests dedupe into one active case, card, flag and support thread',
    callState.cases === 1 && callState.cards === 1 && callState.flags === 1 && callState.tickets === 1 &&
      callState.cardRow?.dispute_case_id === callState.caseRow?.id &&
      callState.ticketRow?.dispute_case_id === callState.caseRow?.id,
    JSON.stringify(callState),
  );

  // Additional tickets for the same match_id collapse into the same open thread.
  const submitCall1 = await asUser('authenticated', P1, async () =>
    j((await q1(`select public.submit_support_ticket($1, 'Live Chat', 'High', $2, $3, $4) as res`, ['Score dispute on my match', M_CALL, room(M_CALL), 'Please review the score.']))?.res),
  );
  const submitCall2 = await asUser('authenticated', P2, async () =>
    j((await q1(`select public.submit_support_ticket($1, 'Live Chat', 'Normal', $2, $3, $4) as res`, ['Opponent score mismatch', M_CALL, room(M_CALL), 'I submitted the correct score.']))?.res),
  );
  ok(
    'submit_support_ticket dedupes repeated tickets for the same match_id into the existing thread',
    submitCall1?.deduplicated === true &&
      submitCall2?.deduplicated === true &&
      submitCall1?.ticket_id === callState.ticketRow?.id &&
      submitCall2?.ticket_id === callState.ticketRow?.id,
    JSON.stringify({ submitCall1, submitCall2 }),
  );
  const callTicketCount = await svc(() => q1(`select count(*)::int as n from public.support_tickets where status = 'open' and match_id = $1`, [M_CALL]));
  ok('only one open ticket remains for the deduped match after multiple submissions', Number(callTicketCount?.n) === 1, JSON.stringify(callTicketCount));

  // ---------- 8) Ticket-only dedupe + dispute case insert links existing ticket ----------
  const tk1 = await asUser('authenticated', P1, async () =>
    j((await q1(`select public.submit_support_ticket($1, 'Live Chat', 'Normal', $2, $3, $4) as res`, ['Need help with match', M_TICKET, room(M_TICKET), 'First message from player.']))?.res),
  );
  const tk2 = await asUser('authenticated', P1, async () =>
    j((await q1(`select public.submit_support_ticket($1, 'Live Chat', 'Normal', $2, $3, $4) as res`, ['Following up on match', M_TICKET, room(M_TICKET), 'Second message from player.']))?.res),
  );
  const tkRow = tk1?.ticket_id ? await svc(() => q1(`select * from public.support_tickets where id = $1`, [tk1.ticket_id])) : null;
  ok(
    'submit_support_ticket creates a ticket + first message, then dedupes the second submission',
    tk1?.deduplicated === false &&
      tk2?.deduplicated === true &&
      tk1?.ticket_id === tk2?.ticket_id &&
      tkRow?.dedupe_key === `match:${M_TICKET}` &&
      tkRow?.match_id === M_TICKET &&
      tkRow?.room_key === room(M_TICKET),
    JSON.stringify({ tk1, tk2, tkRow }),
  );
  ok(
    'deduped follow-up message is appended to the same ticket thread',
    Number((await svc(() => q1(`select count(*)::int as n from public.support_ticket_messages where ticket_id = $1 and is_internal = false`, [tk1?.ticket_id])))?.n) === 2,
  );

  await expectError(
    () =>
      asUser('authenticated', P1, () =>
        db.query(
          `insert into public.support_tickets (player_id, subject, channel, priority, status, match_id)
           values ($1, 'Direct duplicate ticket', 'Live Chat', 'Normal', 'open', $2)`,
          [P1, M_TICKET],
        ),
      ),
    /duplicate key|unique constraint/i,
    'the partial unique index blocks a second open ticket for the same match even on direct insert',
  );

  // Direct player inserts cannot forge resolution fields/status/dispute links/dedupe keys.
  const forged = await asUser('authenticated', P1, async () =>
    q1(
      `insert into public.support_tickets
         (player_id, subject, channel, priority, status, resolution_note, resolution_tag,
          resolved_by, resolved_at, dispute_case_id, dedupe_key)
       values ($1, 'Forged resolved ticket', 'Email', 'Low', 'resolved', 'Other', 'Other',
               $1, now(), null, 'spoofed:key')
       returning *`,
      [P1],
    ),
  );
  ok(
    'direct player insert is forced open with resolution/dispute/dedupe fields cleared',
    forged?.status === 'open' &&
      forged?.resolution_tag === null &&
      forged?.resolution_note === null &&
      forged?.resolved_by === null &&
      forged?.resolved_at === null &&
      forged?.dispute_case_id === null &&
      forged?.dedupe_key === null &&
      forged?.assignee_id === null,
    JSON.stringify(forged),
  );

  await expectError(
    () =>
      asUser('authenticated', P3, () =>
        db.query(
          `insert into public.support_tickets (player_id, subject, channel, priority, match_id)
           values ($1, 'Squatted ticket', 'Live Chat', 'Normal', $2)`,
          [P3, M_TICKET],
        ),
      ),
    /FORBIDDEN/i,
    'a non-participant cannot direct-insert a ticket bound to another player’s match',
  );
  await expectError(
    () =>
      asUser('authenticated', P3, () =>
        db.query(
          `insert into public.support_tickets (player_id, subject, channel, priority, room_key)
           values ($1, 'Squatted room ticket', 'Live Chat', 'Normal', $2)`,
          [P3, room(M_TICKET)],
        ),
      ),
    /FORBIDDEN/i,
    'a non-participant cannot direct-insert a ticket bound to another player’s match room',
  );
  await expectError(
    () =>
      asUser('authenticated', P3, () =>
        db.query(`select public.submit_support_ticket('Squatted ticket', 'Live Chat', 'Normal', $1, $2, 'hello')`, [
          M_TICKET,
          room(M_TICKET),
        ]),
      ),
    /FORBIDDEN/i,
    'submit_support_ticket rejects a non-participant opening or joining another player’s match thread',
  );

  // A conflicting/duplicate score or AI case insert links into the existing ticket + creates a card.
  const case3 = await svc(() =>
    q1(
      `insert into public.dispute_cases
         (h2h_match_id, opened_by, player_a, player_b, game_id, case_type, status, priority, reason, details, metadata)
       values ($1, $2, $3, $4, $5, 'score_dispute', 'open', 'normal',
         'Conflicting score screenshots submitted for the same match.', 'Duplicate score submission detected.',
         '{"source":"duplicate_score"}'::jsonb)
       returning *`,
      [M_TICKET, P1, P1, P2, gameId],
    ),
  );
  const ticketAfterCase = await svc(() => q1(`select * from public.support_tickets where id = $1`, [tk1?.ticket_id]));
  const cardAfterCase = await svc(() => q1(`select * from public.match_dispute_staff_cards where dispute_case_id = $1`, [case3?.id]));
  const internalAfterCase = await svc(() =>
    q(`select * from public.support_ticket_messages where ticket_id = $1 and is_internal = true and body like '%' || $2 || '%'`, [tk1?.ticket_id, case3?.id]),
  );
  ok(
    'a conflicting/duplicate score dispute case auto-creates a staff card linked to the existing deduped ticket',
    Boolean(cardAfterCase?.id) &&
      cardAfterCase?.room_key === room(M_TICKET) &&
      ticketAfterCase?.dispute_case_id === case3?.id &&
      internalAfterCase.length === 1,
    JSON.stringify({ cardAfterCase, ticketAfterCase: ticketAfterCase?.id, internalAfterCase }),
  );
  ok(
    'no extra support ticket was created when the case reused the existing open ticket',
    Number((await svc(() => q1(`select count(*)::int as n from public.support_tickets where status = 'open' and match_id = $1`, [M_TICKET])))?.n) === 1,
  );
  ok('players still see zero cards for the newly linked case', (await asUser('authenticated', P2, async () =>
    Number((await q1(`select count(*)::int as n from public.match_dispute_staff_cards where room_key = $1`, [room(M_TICKET)]))?.n))) === 0);

  // ---------- 9) Public chat report resolution with a tag ----------
  const pub = await svc(async () => {
    const msg = await q1(
      `insert into public.public_chat_messages (game_id, author_id, author_name, body)
       values ($1, $2, 'PlayerHubB', 'buy my coins cheap') returning id`,
      [gameId, P2],
    );
    const report = await q1(
      `insert into public.public_chat_reports
         (message_id, channel_id, reporter_id, reporter_name, reported_user_id, reported_username, reason, details)
       values ($1, $2, $3, 'PlayerHubA', $4, 'PlayerHubB', 'Real-money trading', 'Spam message in public chat.')
       returning *`,
      [msg.id, gameId, P1, P2],
    );
    return report;
  });
  const pubRes = await asUser('authenticated', SUPPORT, async () =>
    j((await q1(`select public.resolve_support_item('public_report', $1, $2, $3) as res`, [pub.id, 'Chat Warning / Mute Issued', 'Warning issued in public chat.']))?.res),
  );
  const pubAfter = await svc(() => q1(`select * from public.public_chat_reports where id = $1`, [pub.id]));
  ok(
    'public chat report resolves with a structured tag, note and resolver',
    pubRes?.ok === true &&
      pubAfter?.status === 'resolved' &&
      pubAfter?.resolution_tag === 'Chat Warning / Mute Issued' &&
      pubAfter?.resolution_note === 'Warning issued in public chat.' &&
      pubAfter?.resolved_by === SUPPORT &&
      Boolean(pubAfter?.resolved_at),
    JSON.stringify({ pubRes, pubAfter }),
  );

  // ---------- 10) Grants ----------
  await expectError(
    () => asUser('anon', null, () => db.query(`select public.resolve_support_item('ticket', $1, 'Other', null)`, [ticketId])),
    /permission denied/i,
    'anon cannot execute resolve_support_item',
  );
  await expectError(
    () => asUser('authenticated', SUPPORT, () => db.query(`select public.ensure_match_dispute_case($1, 'call_admin', 'x', null)`, [room(M_CALL)])),
    /permission denied/i,
    'clients cannot call the internal ensure_match_dispute_case helper',
  );
}
