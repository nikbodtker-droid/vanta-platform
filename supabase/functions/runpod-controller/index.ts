// POST /functions/v1/runpod-controller
//
// RunPod Wake/Sleep Controller for the AI Referee GPU worker.
// Secrets (optional): RUNPOD_API_KEY, RUNPOD_POD_ID, AI_VISION_WORKER_URL (direct mode when RunPod keys are blank).
// Every state transition goes through patchRunPodState(); wakes use ensurePodAwake()
// with a 30-second single-flight lock (duplicate WAKING/AWAKE triggers and concurrent
// Round 1 / H2H / sandbox wakes never send a second startPod).
// Actions:
//   status  { probe? }                   any signed-in user / owner live probe
//   wake    { source: 'h2h', match_id }  match participant or active staff
//   wake    { source: 'tournament', tournament_id }  Owner/Manager, or player inside the Round 1 window
//   wake    { source: 'sandbox' }        Support / Manager / Owner
//   wake    { source: 'manual' }         Owner only (audited via patchRunPodState)
//   sleep                                 Owner only (audited via patchRunPodState)
//   tick                                  service role / cron only (every 2 minutes): active holds,
//                                         Staff Console / backend tournament prewarm 2 minutes before start,
//                                         then 10-minute idle auto-sleep
//
// verify_jwt is false in supabase/config.toml because the pg_net cron tick uses
// the service-role secret (not a user JWT). The handler validates the caller
// inside for every action.
import { handleRunpodController } from '../_shared/runpodController.ts';

Deno.serve((req) => handleRunpodController(req));
