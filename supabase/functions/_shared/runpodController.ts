// RunPod Wake/Sleep Controller for the AI Referee GPU worker.
//
//   * Optional Edge Function secrets: RUNPOD_API_KEY, RUNPOD_POD_ID.
//     Optional overrides: RUNPOD_API_BASE_URL (default https://api.runpod.io/v2),
//     RUNPOD_WORKER_PORT (default 8000), RUNPOD_WORKER_HEALTH_URL.
//     When RUNPOD_API_KEY or RUNPOD_POD_ID is blank, RunPod calls fail silently and
//     AI_VISION_WORKER_URL (local PC / ngrok) is used for direct health status.
//   * Uses RunPod REST API v2: GET /v2/pods/{id} and POST /v2/pods/{id}/action
//     with {"action":"start"} / {"action":"stop"}.
//   * Auto wake (start only when the pod is stopped): H2H match start, live match
//     start, bracket tournament launch / Round 1 start (with a 2-minute prewarm on
//     the cron tick) or AI Stream Sandbox start. The public state stays "waking"
//     until GET /healthz returns 200. Creating a scheduled tournament never wakes.
//   * Single-flight wake lock: duplicate startPod requests are ignored when the row
//     was already WAKING or AWAKE within the last 30 seconds, and a conditional
//     atomic claim prevents simultaneous Round 1 match wakes from starting twice.
//   * All controller row updates go through patchRunPodState(), so state transitions,
//     last_wake_at / last_active_at / last_sleep_at, and Owner Audit Log entries stay
//     consistent across status probes, wake triggers, manual toggles and cron ticks.
//   * Auto sleep: the 2-minute cron tick stops the pod after 10 consecutive
//     idle minutes (zero active match_settlements). GPU billing then drops to $0.
//   * Owner manual Wake/Sleep lives in Platform Settings (owner role only).
//
// This file is the public facade. The implementation is split into:
//   * runpodCore.ts      shared types, constants and small helpers
//   * runpodState.ts     atomic state writes and Owner Audit Log entries
//   * runpodApi.ts       RunPod REST API calls, health probes and direct mode
//   * runpodLifecycle.ts wake/stop logic (ensure, start rollback, stop, manual sleep)
//   * runpodStatus.ts    status probes and reconcile patches
//   * runpodTick.ts     2-minute tick: active holds, prewarm/launch wake, auto-sleep
//   * runpodHttp.ts      HTTP routing, caller auth and per-action permissions
//
// The handler takes injectable dependencies so Node tests can mock Supabase,
// RunPod and the clock; runpod-controller/index.ts only wraps it in Deno.serve.
export {
  ACTIVE_SETTLEMENT_STATUSES,
  IDLE_GRACE_SECONDS,
  WAKE_LOCK_WINDOW_MS,
  TERMINAL_MATCH_STATUSES,
  MATCHES_PER_POD,
  POD_CONTAINER_DISK_GB,
  POD_VOLUME_DISK_GB,
  DEFAULT_MAX_PODS,
} from './runpodCore.ts';
export type {
  AiWorkerPodStatus,
  AiWorkerProvider,
  AiWorkerState,
  ControllerRow,
  DirectWorkerConfig,
  EnsurePodAwakeDeps,
  FetchLike,
  PatchRunPodStateInput,
  PublicAiWorkerStatus,
  RunpodConfig,
  RunPodStateAudit,
  RunpodControllerDeps,
  WakeRequestInput,
} from './runpodCore.ts';
export { readDirectWorkerConfig, readRunpodConfig } from './runpodApi.ts';
export { patchRunPodState } from './runpodState.ts';
export { ensurePodAwake, notifyRunpodAwake } from './runpodLifecycle.ts';
export { handleRunpodController } from './runpodHttp.ts';
export {
  cleanupStaleMatchRoutes,
  reconcileWorkerPods,
  getWorkerPodsSummary,
  mergePodStatus,
  scaleInAllWorkerPods,
} from './runpodAutoscaler.ts';
