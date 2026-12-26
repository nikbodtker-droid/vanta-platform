// POST /functions/v1/verify-live-ready  Body: { match_id }
// "Ready" live guard for a locked match. See ../_shared/verifyLiveReady.ts for the
// full flow (Twitch live check, both-player EventSub subscriptions, atomic start).
//
// Secrets: TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_WEBHOOK_SECRET
import { handleVerifyLiveReady } from '../_shared/verifyLiveReady.ts';

Deno.serve((req) => handleVerifyLiveReady(req));
