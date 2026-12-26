// POST /functions/v1/twitch-eventsub — legacy EventSub callback alias (verify_jwt = false).
// Kept so already-created subscriptions keep working; new subscriptions point at
// /functions/v1/twitch-eventsub-webhook (same handler, see ../_shared/twitchWebhook.ts).
import { handleTwitchWebhook } from '../_shared/twitchWebhook.ts';

Deno.serve((req) => handleTwitchWebhook(req));
