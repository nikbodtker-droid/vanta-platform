import type { Tournament } from '../types';

export type TournamentWakeScheduleStatus = 'scheduled' | 'live' | 'completed' | 'cancelled';

export interface TournamentWakeScheduleRow {
  tournamentId: string;
  startsAt: string;
  status: TournamentWakeScheduleStatus;
  entrantCount: number;
}

/**
 * Shape sent to the backend `ai_tournament_schedule_sync` RPC for the 2-minute
 * RunPod prewarm cron. Creating or syncing a schedule never wakes RunPod; only
 * the backend launch hook / prewarm window calls ensurePodAwake.
 */
export function tournamentWakeScheduleFor(
  tournament: Pick<Tournament, 'id' | 'startsAt' | 'status' | 'registeredPlayers'>,
  statusOverride?: TournamentWakeScheduleStatus,
): TournamentWakeScheduleRow | null {
  if (!tournament.id || !Number.isFinite(tournament.startsAt)) return null;
  const raw = statusOverride ?? tournament.status ?? 'scheduled';
  const status: TournamentWakeScheduleStatus = ['scheduled', 'live', 'completed', 'cancelled'].includes(raw)
    ? (raw as TournamentWakeScheduleStatus)
    : 'scheduled';
  return {
    tournamentId: tournament.id,
    startsAt: new Date(tournament.startsAt).toISOString(),
    status,
    entrantCount: Math.max(0, tournament.registeredPlayers?.length ?? 0),
  };
}
