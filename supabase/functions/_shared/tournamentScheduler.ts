// Backend tournament wake scheduler used by the 2-minute runpod-controller cron.
//
// A tournament is due for Round 1 prewarm when it is still scheduled and its start
// time is inside the 2-minute window around now (2 minutes before through 2 minutes
// after, so a delayed cron tick still catches the start). It must have at least two
// entrants. Both backend tournaments (public.tournaments + tournament_registrations)
// and Staff Console local tournaments mirrored through ai_tournament_schedule_sync
// (public.tournament_wake_schedules) are checked.
//
// Staff Console rows carry an expires_at heartbeat (renewed while the browser
// scheduler runs) and a launch_wake_pending flag set when the bracket goes live.
// Expired rows are never used, so a closed browser cannot prewarm stale demo events.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';

export const TOURNAMENT_PREWARM_MS = 2 * 60 * 1000;

interface Candidate {
  id: string;
  startsAt: number;
}

function inPrewarmWindow(startsAt: number, nowMs: number): boolean {
  return startsAt >= nowMs - TOURNAMENT_PREWARM_MS && startsAt <= nowMs + TOURNAMENT_PREWARM_MS;
}

/** Earliest scheduled tournament with at least 2 entrants starting inside the
 *  Round 1 prewarm window. Returns null on any read failure (the cron stays safe). */
export async function findTournamentStartingSoon(
  supabase: SupabaseClient,
  nowMs: number,
): Promise<string | null> {
  const candidates: Candidate[] = [];
  const fromIso = new Date(nowMs - TOURNAMENT_PREWARM_MS).toISOString();
  const untilIso = new Date(nowMs + TOURNAMENT_PREWARM_MS).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  try {
    const { data: rows, error } = await supabase
      .from('tournaments')
      .select('id, starts_at')
      .eq('status', 'scheduled')
      .gte('starts_at', fromIso)
      .lte('starts_at', untilIso)
      .limit(100);
    if (!error && Array.isArray(rows)) {
      const due = (rows as Record<string, unknown>[])
        .map((row) => ({ id: String(row.id ?? ''), startsAt: Date.parse(String(row.starts_at ?? '')) }))
        .filter((row) => row.id && Number.isFinite(row.startsAt) && inPrewarmWindow(row.startsAt, nowMs));
      if (due.length > 0) {
        const { data: regs, error: regError } = await supabase
          .from('tournament_registrations')
          .select('tournament_id')
          .in('tournament_id', due.map((row) => row.id));
        if (!regError && Array.isArray(regs)) {
          for (const tournament of due) {
            const count = regs.filter(
              (reg) => String((reg as Record<string, unknown>).tournament_id ?? '') === tournament.id,
            ).length;
            if (count >= 2) candidates.push(tournament);
          }
        }
      }
    }
  } catch {
    // Fall through to the Staff Console schedule mirror.
  }

  try {
    const { data: rows, error } = await supabase
      .from('tournament_wake_schedules')
      .select('tournament_id, starts_at, entrant_count, expires_at')
      .eq('status', 'scheduled')
      .gt('expires_at', nowIso)
      .gte('starts_at', fromIso)
      .lte('starts_at', untilIso)
      .limit(100);
    if (!error && Array.isArray(rows)) {
      for (const raw of rows as Record<string, unknown>[]) {
        const id = String(raw.tournament_id ?? '');
        const startsAt = Date.parse(String(raw.starts_at ?? ''));
        const entrants = Number(raw.entrant_count ?? 0) || 0;
        if (!id || !Number.isFinite(startsAt) || entrants < 2) continue;
        if (!inPrewarmWindow(startsAt, nowMs)) continue;
        if (candidates.some((item) => item.id === id)) continue;
        candidates.push({ id, startsAt });
      }
    }
  } catch {
    // Keep any backend tournament candidates found above.
  }

  candidates.sort((a, b) => a.startsAt - b.startsAt);
  return candidates[0]?.id ?? null;
}

/** Live Staff Console tournament mirrored with launch_wake_pending = true. */
export async function findPendingLaunchWake(
  supabase: SupabaseClient,
  nowMs: number,
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('tournament_wake_schedules')
      .select('tournament_id, expires_at')
      .eq('status', 'live')
      .eq('launch_wake_pending', true)
      .gt('expires_at', new Date(nowMs).toISOString())
      .limit(25);
    if (error || !Array.isArray(data)) return null;
    const row = (data as Record<string, unknown>[]).find((item) => String(item.tournament_id ?? ''));
    return row ? String(row.tournament_id) : null;
  } catch {
    return null;
  }
}

/** Clear the Staff Console launch flag after the backend wake request succeeded. */
export async function markLaunchWakeConsumed(
  supabase: SupabaseClient,
  tournamentId: string,
): Promise<void> {
  try {
    const { error } = await supabase
      .from('tournament_wake_schedules')
      .update({ launch_wake_pending: false })
      .eq('tournament_id', tournamentId);
    if (error) console.warn('[runpod-controller] launch wake flag clear failed', error.message);
  } catch (error) {
    console.warn('[runpod-controller] launch wake flag clear failed', error);
  }
}
