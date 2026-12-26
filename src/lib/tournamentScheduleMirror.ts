import type { Tournament } from '../types';
import { tournamentWakeScheduleFor, type TournamentWakeScheduleRow } from './tournamentWakeSchedule';

export type TournamentScheduleSource = Pick<
  Tournament,
  'id' | 'startsAt' | 'status' | 'registeredPlayers' | 'createdInStaffConsole'
>;

export interface TournamentScheduleMirrorOptions {
  /** Backend RPC wrapper. Returns false so the next Staff Console tick retries. */
  sync: (row: TournamentWakeScheduleRow) => Promise<boolean>;
  now?: () => number;
}

const HEARTBEAT_MS = 30_000;

/**
 * Mirrors Staff Console-created tournament schedules to the backend prewarm cron.
 *
 * Seed/demo events are skipped. Scheduled/live rows renew the backend row's
 * 2-minute heartbeat every 30 seconds. Terminal rows sync once so the backend
 * clears launch_wake_pending. Failed syncs retry on the next tick. Syncing never
 * wakes RunPod; the backend cron prewarms and triggers the launch wake.
 */
export function createTournamentScheduleMirror({
  sync,
  now = Date.now,
}: TournamentScheduleMirrorOptions): { sync: (tournament: TournamentScheduleSource) => void } {
  const sentKeys = new Map<string, string>();
  return {
    sync(tournament: TournamentScheduleSource): void {
      if (!tournament.createdInStaffConsole) return;
      const row = tournamentWakeScheduleFor(tournament);
      if (!row) return;
      const heartbeat =
        row.status === 'scheduled' || row.status === 'live' ? Math.floor(now() / HEARTBEAT_MS) : 'final';
      const key = `${row.startsAt}|${row.status}|${row.entrantCount}|${heartbeat}`;
      if (sentKeys.get(row.tournamentId) === key) return;
      sentKeys.set(row.tournamentId, key);
      const clearOnFailure = () => {
        if (sentKeys.get(row.tournamentId) === key) sentKeys.delete(row.tournamentId);
      };
      void sync(row)
        .then((ok) => {
          if (!ok) clearOnFailure();
        })
        .catch(clearOnFailure);
    },
  };
}
