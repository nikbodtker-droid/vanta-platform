import type { AppDatabase, LaunchChecklistState } from '../types';
import type { StreamSelfTestResult } from './finalPolish';

export type LaunchChecklistStepId = 'account' | 'twitch' | 'stream' | 'first_match';

export interface LaunchChecklistStep {
  id: LaunchChecklistStepId;
  number: number;
  title: string;
  description: string;
  done: boolean;
  /** Where the step action sends the player (null for the auto-checked account step). */
  to: string | null;
  actionLabel: string;
}

export interface LaunchChecklistView {
  steps: LaunchChecklistStep[];
  doneCount: number;
  total: number;
  allDone: boolean;
  dismissed: boolean;
  dismissedAt: number | null;
  streamTestLabel: string | null;
}

export interface LaunchChecklistInput {
  account: boolean;
  twitchLinked: boolean;
  streamPassed: boolean;
  streamLabel?: string | null;
  firstMatch: boolean;
  dismissedAt?: number | null;
}

export const DEFAULT_LAUNCH_CHECKLIST: LaunchChecklistState = {
  dismissedAt: null,
  streamTestPassedAt: null,
  streamTestLabel: null,
};

export function normalizeLaunchChecklist(raw: unknown): LaunchChecklistState {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    dismissedAt: typeof value.dismissedAt === 'number' ? value.dismissedAt : null,
    streamTestPassedAt: typeof value.streamTestPassedAt === 'number' ? value.streamTestPassedAt : null,
    streamTestLabel: typeof value.streamTestLabel === 'string' ? value.streamTestLabel : null,
  };
}

/** Build the 4 steps in display order. Step 1 is always auto-checked for an existing account. */
export function buildLaunchChecklist(input: LaunchChecklistInput): LaunchChecklistView {
  const steps: LaunchChecklistStep[] = [
    {
      id: 'account',
      number: 1,
      title: 'Create VANTA Account',
      description: 'Your competitor account is active and verified.',
      done: input.account,
      to: null,
      actionLabel: 'Account Active',
    },
    {
      id: 'twitch',
      number: 2,
      title: 'Link Twitch OAuth Account',
      description: 'Connect your Twitch channel so VANTA can verify your live stream and VODs.',
      done: input.twitchLinked,
      to: '/profile#twitch-connect',
      actionLabel: 'Link Twitch',
    },
    {
      id: 'stream',
      number: 3,
      title: 'Pass 5-Second "Test My Stream" Check',
      description: 'Confirm Module A: 720p30 or higher, VODs enabled and Clips enabled.',
      done: input.streamPassed,
      to: '/play#stream-test',
      actionLabel: 'Run 5-Second Check',
    },
    {
      id: 'first_match',
      number: 4,
      title: 'Enter Your First Cash or Free Practice Match',
      description: 'Create or join a Head-to-Head cash match or free practice match from the lobby.',
      done: input.firstMatch,
      to: '/play?mode=challenge#h2h-match-setup',
      actionLabel: 'Enter a Match',
    },
  ];
  const doneCount = steps.filter((step) => step.done).length;
  const dismissedAt = input.dismissedAt ?? null;
  return {
    steps,
    doneCount,
    total: steps.length,
    allDone: doneCount === steps.length,
    dismissed: dismissedAt !== null,
    dismissedAt,
    streamTestLabel: input.streamLabel ?? null,
  };
}

/** First-match step: at least one live (not cancelled, voided or expired) match or tournament entry. */
export function demoHasEnteredFirstMatch(db: AppDatabase): boolean {
  const liveStatuses = new Set(['pending_teammate', 'open', 'in_progress', 'awaiting_confirmation', 'disputed', 'completed']);
  if (db.matches.some((match) => liveStatuses.has(match.status))) return true;
  return db.tournaments.some(
    (tournament) =>
      tournament.status !== 'cancelled' && tournament.registeredPlayers.some((player) => player.isUser),
  );
}

/** Demo-mode checklist derived from the persisted demo database. */
export function demoLaunchChecklist(db: AppDatabase): LaunchChecklistView {
  const state = normalizeLaunchChecklist(db.launchChecklist);
  return buildLaunchChecklist({
    account: true,
    twitchLinked: Boolean(db.profile.twitchUserId),
    streamPassed: state.streamTestPassedAt !== null,
    streamLabel: state.streamTestLabel,
    firstMatch: demoHasEnteredFirstMatch(db),
    dismissedAt: state.dismissedAt,
  });
}

/**
 * A stream self-test counts only when the run passed and the 720p30+ quality,
 * VOD and Clips checks are all READY.
 */
export function streamSelfTestQualifies(result: StreamSelfTestResult | null | undefined): boolean {
  if (!result || result.passed !== true || !Array.isArray(result.readiness)) return false;
  const byId = new Map(result.readiness.map((check) => [check.id, check]));
  return ['quality', 'vod', 'clips'].every((id) => byId.get(id as never)?.ready === true);
}

/** Short label stored with the passed stream test (for example \"720p30 · VOD · Clips\"). */
export function streamSelfTestLabel(result: StreamSelfTestResult): string {
  const quality = result.readiness.find((check) => check.id === 'quality');
  const qualityText = quality?.message || '720p30+';
  return `${qualityText} · VOD · Clips`.slice(0, 80);
}

export function launchChecklistHref(step: LaunchChecklistStep): string | null {
  return step.done ? null : step.to;
}
