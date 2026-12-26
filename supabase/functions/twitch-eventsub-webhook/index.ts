// POST /functions/v1/twitch-eventsub-webhook — public Twitch EventSub webhook (verify_jwt = false).
// HMAC signature check, challenge echo, and stream.offline disconnect handling.
// See ../_shared/twitchWebhook.ts for the full flow.
import { handleTwitchWebhook } from '../_shared/twitchWebhook.ts';

Deno.serve((req) => handleTwitchWebhook(req));
