// POST/PATCH /functions/v1/admin-tournaments — Manager + Owner tournament director.
// POST: create a Win-and-Advance Single-Elimination bracket tournament. Every event is a
//   bracket with any typed max capacity from 2 to 10,000 entrants or teams; at the start
//   date/time the bracket starts with only the teams that registered. Battle Royale titles
//   (Warzone, Fortnite, Battlefield 6) run 1v1 Solo or 2v2 Duo Team Kill-Race brackets;
//   Sports and 1v1 Gunfight titles run direct 1v1 brackets. Optionally loads a saved bracket
//   template from public.tournament_templates (game, bracket_mode, format_card, bracket_size,
//   prize structure and prize split).
//   Prize pool mode: prize_pool_mode = 'dynamic' (default; entrants × entry fee × (1 − fee))
//   or 'guaranteed' with guaranteed_prize_pool = $X. Guaranteed events are always free to
//   enter (entry_fee = 0); the fixed pool is paid regardless of entrants and funded by the
//   platform. Stored on tournaments.prize_pool_mode / guaranteed_prize_pool and exposed with
//   platform_top_up in the tournament_finance view (migration 0010).
// PATCH: { id, action: 'launch' | 'cancel', reason } — launch locks registration and arms
//   the Win-and-Advance bracket, then wakes the RunPod AI worker. Creating a scheduled
//   tournament does NOT wake the pod (it stays sleeping at $0/hr until launch / Round 1).
//   Cancel policy: scheduled (not started) => 100% Mass Refund + reward clawback; live
//   (started) => cancelled with NO refunds.
import {
  json,
  preflight,
  readReason,
  requireStaff,
  rpcError,
  serviceClient,
  writeAudit,
} from '../_shared/http.ts';
import { ensurePodAwake } from '../_shared/runpodController.ts';

async function wakeAiWorkerForTournamentLaunch(supabase: ReturnType<typeof serviceClient>, tournamentId: string) {
  try {
    await ensurePodAwake(supabase, { source: 'tournament', tournamentId });
  } catch (error) {
    // A RunPod wake failure must never fail tournament launch.
    console.error('[admin-tournaments] AI worker wake failed', error);
  }
}

Deno.serve(async (req) => {
  const pre = preflight(req);
  if (pre) return pre;

  const supabase = serviceClient();
  const auth = await requireStaff(req, supabase, 'tournaments.manage');
  if ('error' in auth) return auth.error;
  const { staff } = auth;

  try {
    const body = (req.method === 'GET' ? {} : await req.json()) as Record<string, unknown>;

    if (req.method === 'GET') {
      const { data, error } = await supabase
        .from('tournament_finance')
        .select('*')
        .order('status');
      if (error) return json({ error: error.message }, 400);
      return json({ tournaments: data });
    }
    if (req.method !== 'POST' && req.method !== 'PATCH') return json({ error: 'METHOD_NOT_ALLOWED' }, 405);

    const reason = readReason(body);
    if (!reason) return json({ error: 'REASON_REQUIRED' }, 400);

    /* ------------------------------ CREATE ------------------------------ */
    if (req.method === 'POST') {
      const gameId = String(body.game_id ?? '');
      const { data: game } = await supabase.from('games_config').select('id, name, is_active').eq('id', gameId).maybeSingle();
      if (!game) return json({ error: 'GAME_NOT_FOUND' }, 404);
      if (!game.is_active) return json({ error: 'GAME_IN_MAINTENANCE', message: 'Set the game Active in Platform Settings first.' }, 400);

      const title = String(body.title ?? '').trim();
      if (title.length < 4 || title.length > 60) return json({ error: 'INVALID_TITLE', rule: '4–60 characters' }, 400);
      let entryFee = Math.round(Number(body.entry_fee ?? 0) * 100) / 100;
      // $0 = free-entry tournament (earns no VIP cashback and never counts toward affiliate unlock).
      if (!(entryFee >= 0 && entryFee <= 500)) return json({ error: 'INVALID_ENTRY_FEE', rule: '$0–$500' }, 400);

      // Resolve an optional Tournament Builder bracket template ("bracket:<id>" or "<id>").
      const templateRefRaw = String(body.template_id ?? body.templateId ?? '').trim();
      const templateId = templateRefRaw.startsWith('bracket:') ? templateRefRaw.slice('bracket:'.length) : templateRefRaw;
      let template: Record<string, unknown> | null = null;
      if (templateId) {
        const { data: tpl } = await supabase.from('tournament_templates').select('*').eq('id', templateId).maybeSingle();
        if (!tpl) return json({ error: 'TEMPLATE_NOT_FOUND' }, 404);
        if (!tpl.is_active) return json({ error: 'TEMPLATE_INACTIVE', message: 'Activate the bracket template or pick another one.' }, 400);
        if (tpl.game_id !== gameId) return json({ error: 'TEMPLATE_GAME_MISMATCH', rule: 'Pick a bracket template for the selected game.' }, 400);
        template = tpl as Record<string, unknown>;
      }

      const bracketMode = String(template?.bracket_mode ?? body.bracket_mode ?? body.bracketMode ?? '1v1');
      if (bracketMode !== '1v1' && bracketMode !== '2v2') {
        return json({ error: 'INVALID_BRACKET_MODE', rule: "bracket_mode must be '1v1' or '2v2'" }, 400);
      }
      const battleRoyale = ['warzone', 'fortnite', 'bf6'].includes(gameId);
      if (bracketMode === '2v2' && !battleRoyale) {
        return json({ error: 'INVALID_BRACKET_MODE', rule: '2v2 Duo Team Brackets are only for COD: Warzone, Fortnite and Battlefield 6.' }, 400);
      }
      const bracketSize = Math.round(Number(body.bracket_size ?? body.bracketSize ?? body.capacity ?? template?.bracket_size ?? 0));
      if (!Number.isInteger(bracketSize) || bracketSize < 2 || bracketSize > 10000) {
        return json({ error: 'INVALID_BRACKET_SIZE', rule: 'Whole-number max team capacity from 2 to 10,000' }, 400);
      }
      const formatCard = String(template?.format_card ?? body.format_card ?? body.formatCard ?? '').trim();
      if (!formatCard) return json({ error: 'FORMAT_CARD_REQUIRED', rule: 'Pick a Format Card from the game H2H format list.' }, 400);

      // Dynamic Prize Pool (share of entry fees) vs Guaranteed Fixed Prize Pool ($X regardless of entrants).
      const poolModeRaw = String(template?.prize_structure ?? body.prize_pool_mode ?? body.prizePoolMode ?? 'dynamic');
      if (poolModeRaw !== 'dynamic' && poolModeRaw !== 'guaranteed') {
        return json(
          { error: 'INVALID_PRIZE_POOL_MODE', rule: "prize_pool_mode must be 'dynamic' or 'guaranteed'" },
          400,
        );
      }
      const prizePoolMode = poolModeRaw as 'dynamic' | 'guaranteed';
      let guaranteedPrizePool: number | null = null;
      if (prizePoolMode === 'guaranteed') {
        // Guaranteed-prize tournaments are always free to enter ($0). The platform funds the fixed pool.
        entryFee = 0;
        const amount = Math.round(Number(body.guaranteed_prize_pool ?? body.guaranteedPrizePool ?? template?.guaranteed_prize_pool) * 100) / 100;
        if (!Number.isFinite(amount) || amount < 1 || amount > 1_000_000) {
          return json({ error: 'INVALID_GUARANTEED_PRIZE_POOL', rule: '$1–$1,000,000' }, 400);
        }
        guaranteedPrizePool = amount;
      }

      if (!body.starts_at) {
        return json({ error: 'START_TIME_REQUIRED', rule: 'starts_at must be a future date and time' }, 400);
      }
      const startsAt = new Date(String(body.starts_at));
      if (Number.isNaN(startsAt.getTime()) || startsAt.getTime() <= Date.now()) {
        return json({ error: 'INVALID_START_TIME', rule: 'starts_at must be a future date and time' }, 400);
      }

      // Prize split: templates store percentages (50/30/20); tournaments store fractions (0.5/0.3/0.2).
      const rawSplit = Array.isArray(template?.payout_split)
        ? (template!.payout_split as unknown[])
        : Array.isArray(body.prize_split)
          ? (body.prize_split as unknown[])
          : [50, 30, 20];
      let splitNums = rawSplit.map((value) => Number(value));
      if (splitNums.every((value) => Number.isFinite(value) && value >= 0) && splitNums.length >= 1 && splitNums.length <= 10) {
        const total = splitNums.reduce((sum, value) => sum + value, 0);
        if (Math.abs(total - 100) < 0.01) splitNums = splitNums.map((value) => value / 100);
        else if (Math.abs(total - 1) > 0.001) return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Prize split must total 100%.' }, 400);
      } else {
        return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Prize split must contain 1–10 numeric places.' }, 400);
      }
      const payoutSplit = splitNums.map((value) => Math.round(value * 10000) / 10000);

      const format = 'single_elimination';

      const { data: split, error: splitError } = await supabase.from('platform_settings').select('tournament_fee_pct').eq('id', true).single();
      if (splitError || !split) return json({ error: 'SETTINGS_NOT_FOUND' }, 500);

      const { data: saved, error } = await supabase
        .from('tournaments')
        .insert({
          title,
          tagline: String(body.tagline ?? '').trim() || `${game.name} · ${bracketMode === '2v2' ? '2v2 Duo Team' : '1v1 Solo'} ${battleRoyale ? 'Kill-Race' : 'Win-and-Advance'} Bracket`,
          description: body.description ?? null,
          game_id: gameId,
          format,
          bracket_mode: bracketMode,
          format_card: formatCard,
          bracket_size: bracketSize,
          division: String(body.division ?? 'Open Division'),
          entry_fee: entryFee,
          capacity: bracketSize,
          prize_split: payoutSplit,
          prize_pool_mode: prizePoolMode,
          guaranteed_prize_pool: guaranteedPrizePool,
          status: 'scheduled',
          rules: Array.isArray(body.rules) ? body.rules.map(String) : [],
          starts_at: startsAt.toISOString(),
          created_by: staff.id,
        })
        .select('*')
        .single();
      if (error) return json({ error: error.message }, 400);

      await writeAudit(supabase, staff, {
        actionType: 'tournament.create',
        targetTable: 'tournaments',
        targetId: saved.id,
        summary: `Created bracket tournament "${title}" (${game.name}, Win-and-Advance Single Elimination, ${bracketMode === '2v2' ? '2v2 Duo Team' : '1v1 Solo'} bracket, ${formatCard}, ${bracketSize} entrants, ${entryFee === 0 ? (prizePoolMode === 'guaranteed' ? `free entry, guaranteed $${guaranteedPrizePool} prize pool` : 'free entry') : `$${entryFee} entry`}, ${
          prizePoolMode === 'guaranteed'
            ? `guaranteed fixed $${guaranteedPrizePool} prize pool`
            : 'dynamic prize pool'
        }, fee ${split.tournament_fee_pct}%).`,
        reason,
        before: null,
        after: saved,
      });
      // Scheduled tournament creation must keep the RunPod pod sleeping ($0.00/hr).
      // The wake ping fires only on launch / Round 1 start.
      return json({ ok: true, tournament: saved }, 201);
    }

    /* ------------------------- LAUNCH / CANCEL -------------------------- */
    const id = String(body.id ?? '');
    const action = String(body.action ?? '');
    if (!id || !['launch', 'cancel'].includes(action)) return json({ error: 'INVALID_ACTION' }, 400);

    const { data: tournament } = await supabase.from('tournaments').select('*').eq('id', id).maybeSingle();
    if (!tournament) return json({ error: 'TOURNAMENT_NOT_FOUND' }, 404);

    if (action === 'launch') {
      if (tournament.status !== 'scheduled') return json({ error: 'INVALID_STATUS', status: tournament.status }, 400);
      const { count: entrantCount, error: countError } = await supabase
        .from('tournament_registrations')
        .select('id', { count: 'exact', head: true })
        .eq('tournament_id', id);
      if (countError) return json({ error: countError.message }, 400);
      if ((entrantCount ?? 0) < 2) {
        return json({ error: 'NOT_ENOUGH_ENTRANTS', rule: 'At least 2 registered entrants are required to launch a bracket tournament.' }, 400);
      }
      const { data: saved, error } = await supabase
        .from('tournaments')
        .update({ status: 'live', starts_at: new Date().toISOString() })
        .eq('id', id)
        .select('*')
        .single();
      if (error) return json({ error: error.message }, 400);
      await writeAudit(supabase, staff, {
        actionType: 'tournament.launch',
        targetTable: 'tournaments',
        targetId: id,
        summary: `Launched tournament "${tournament.title}" — registration locked, Win-and-Advance Single-Elimination bracket armed.`,
        reason,
        before: { status: tournament.status, starts_at: tournament.starts_at },
        after: { status: 'live', starts_at: saved.starts_at },
      });
      // Launch arms Round 1: wake the RunPod AI worker now so the pod is ready.
      await wakeAiWorkerForTournamentLaunch(supabase, String(id));
      return json({ ok: true, tournament: saved });
    }

    // Cancel policy: 100% Mass Refund only when cancelled BEFORE start (scheduled).
    // Cancelling a live/started event issues no refunds; missed tournament matches are never refunded.
    if (['cancelled', 'completed'].includes(tournament.status)) {
      return json({ error: 'INVALID_STATUS', status: tournament.status }, 400);
    }
    const beforeStart = tournament.status === 'scheduled';
    const refunded: string[] = [];
    if (beforeStart) {
      const { data: registrations } = await supabase
        .from('tournament_registrations')
        .select('user_id, spend_split')
        .eq('tournament_id', id);
      const fee = Number(tournament.entry_fee);
      for (const reg of registrations ?? []) {
        if (fee <= 0) {
          // Free-entry tournament: nothing was locked, nothing to refund.
          refunded.push(reg.user_id);
          continue;
        }
        // Restore the original bucket split: Play Credits portion back to Play Credits,
        // cash portion back to Available Cash (see refund_entry_split in 0005).
        const { error: refundError } = await supabase.rpc('refund_entry_split', {
          p_user: reg.user_id,
          p_amount: fee,
          p_split: reg.spend_split ?? { play_credits: 0, cash: fee },
          p_reference: `tournament-cancel:${id}:${reg.user_id}`,
          p_title: `Tournament cancelled · 100% Mass Refund · ${tournament.title}`,
          p_detail: 'Entry fee refunded to its original wallet buckets ($0 fee)',
          p_escrow_amount: fee,
        });
        if (refundError) {
          console.error('[admin-tournaments] refund failed', reg.user_id, refundError.message);
          continue;
        }
        // Reverse the VIP cashback credited on this entry and any affiliate commission it paid.
        const { error: clawbackError } = await supabase.rpc('clawback_tournament_rewards', {
          p_tournament_id: id,
          p_user: reg.user_id,
        });
        if (clawbackError) {
          console.error('[admin-tournaments] reward clawback failed', reg.user_id, clawbackError.message);
        }
        refunded.push(reg.user_id);
      }
    }
    const { data: saved, error } = await supabase
      .from('tournaments')
      .update({
        status: 'cancelled',
        cancelled_before_start: beforeStart,
        cancellation_refund_pct: beforeStart ? 100 : 0,
      })
      .eq('id', id)
      .select('*')
      .single();
    if (error) return json({ error: error.message }, 400);
    await writeAudit(supabase, staff, {
      actionType: 'tournament.cancel',
      targetTable: 'tournaments',
      targetId: id,
      summary: beforeStart
        ? `Cancelled tournament "${tournament.title}" before start and issued a 100% Mass Refund to ${refunded.length} entrant(s).`
        : `Cancelled live tournament "${tournament.title}" — no refunds issued (started events and missed tournament matches are non-refundable).`,
      reason,
      before: { status: tournament.status },
      after: {
        status: 'cancelled',
        cancelled_before_start: beforeStart,
        cancellation_refund_pct: beforeStart ? 100 : 0,
        refunded_players: refunded,
      },
    });
    return json({
      ok: true,
      tournament: saved,
      refunded: refunded.length,
      policy: beforeStart ? 'mass_refund_100' : 'no_refunds',
    });
  } catch (error) {
    console.error('[admin-tournaments]', error);
    return json({ error: 'BAD_REQUEST', detail: String(error) }, 400);
  }
});
