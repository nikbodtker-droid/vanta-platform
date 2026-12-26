# Twitch Staging Rollout Checklist

Short path to a working Twitch flow on staging. Commands use Supabase CLI 3.x and the linked project (`supabase link --project-ref <project-ref> --yes`).

## 0. Pre-checks (local)

- [ ] `npm test` passes (webhook, VOD, verify-live-ready handler tests).
- [ ] `npm run test:db` passes (or `npm i --no-save @electric-sql/pglite` first) — applies every migration in PGlite and checks the Twitch schema, views, triggers and RPC guards.
- [ ] `npm run build` passes.

## 1. Twitch Developer Console

- [ ] Create or select the Twitch application for staging.
- [ ] OAuth Redirect URL: `https://<project-ref>.supabase.co/auth/v1/callback` (exact match; add the staging URL too if the app is shared).
- [ ] Copy the Client ID and Client Secret.

## 2. Edge Function secrets

- [ ] Set `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_WEBHOOK_SECRET` (10–100 printable ASCII characters):
  `supabase secrets set --remote=<project-ref> TWITCH_CLIENT_ID=... TWITCH_CLIENT_SECRET=... TWITCH_WEBHOOK_SECRET=...`
- [ ] Optional: `TWITCH_EVENTSUB_CALLBACK_URL=https://<project-ref>.supabase.co/functions/v1/twitch-eventsub-webhook` (this is the default).
- [ ] Never put these values in `config.toml`, `.env*` or the repo.

## 3. Apply the Twitch migration

- [ ] Confirm a staging DB backup exists.
- [ ] Apply pending migrations (includes `20261224000002_twitch_oauth_tracking.sql`):
  `supabase db push --remote=<project-ref> --include-all` (or paste the migration into the SQL editor). The CLI asks for the DB password unless it is cached.
- [ ] Quick SQL check: `select count(*) from match_twitch_review;` works, `app_matches` exposes no VOD/EventSub columns, and `start_h2h_match` only answers `LIVE_CHECK_REQUIRED` unless the match is already live.

## 4. Deploy the Edge Functions

- [ ] Deploy all Twitch functions (the legacy alias stays until the smoke test passes):
  `supabase functions deploy sync-twitch-oauth-profile verify-live-ready twitch-eventsub-webhook generate-match-vods twitch-eventsub --remote=<project-ref> --use-api --yes`
- [ ] Check `supabase/config.toml`: `twitch-eventsub-webhook` has JWT verification OFF (Twitch signs requests); the other four have it ON.
- [ ] `supabase functions list --remote=<project-ref>` shows all five.
- [ ] Build and deploy the web app with the staging Supabase values (`VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`): `npm run build`, then publish `dist/` to the staging host. The deployed app origin must be in the Auth redirect list below.

## 5. Supabase Auth — required for Twitch login

Without these steps `/auth/v1/authorize?provider=twitch` returns HTTP 400 `Unsupported provider: provider is not enabled`.

- [ ] Authentication → Providers → Twitch: enable it, paste the Twitch Client ID and Client Secret.
- [ ] Authentication → Settings: enable manual linking (`security_manual_linking_enabled`). Required for “Connect with Twitch” on existing email accounts.
- [ ] Authentication → URL Configuration: Site URL = staging app origin (for example `https://<app-host>`), Redirect URLs add `https://<app-host>/**` (and the preview URL if used).
- [ ] Sanity check:
  `curl -s -H "apikey: <publishable-key>" https://<project-ref>.supabase.co/auth/v1/settings` shows `"twitch":true`; clicking “Continue with Twitch” opens the Twitch consent screen.

## 6. Live smoke test (staging, real Twitch accounts)

Use two Twitch accounts linked to two VANTA accounts. Use a free or low-fee match format if fees block the test.

- [ ] Sign in with Twitch as a new user → returns to the app signed in → `sync-twitch-oauth-profile` fills `profiles.twitch_user_id`, `twitch_username`, `twitch_broadcaster_type`, `twitch_account_created_at`.
- [ ] Existing email user: Profile → Connect with Twitch → returns to `/play?twitch=linked` → card shows Verified Owner with the locked Twitch login. Linking the same Twitch to a second VANTA account is rejected.
- [ ] Match room while offline: press Ready → rejected with “You are not live on Twitch right now”.
- [ ] Both captains live on Twitch, press Ready → status `live`, `match_started_at` set, `p1_eventsub_id` and `p2_eventsub_id` set, system chat note shown. Twitch CLI `twitch api get eventSubSubscriptions` shows two `stream.offline` subscriptions for the webhook callback.
- [ ] Stop one stream mid-match → webhook fires: match `status=disputed`, `dispute_status=flagged_disconnect`, `pN_disconnected_at` set, one `disputes` row, one `anti_cheat_flags` row, system note; room shows the red disconnect banner; score confirm is blocked (`PAYOUT_FROZEN`).
- [ ] VOD links appear after Twitch publishes the VOD (or Console → Disputes → Stream & VOD Review → Regenerate). `?t=XhYmZs` links open near match start minus buffer; muted/short/missing warnings show when expected.
- [ ] Support/Owner resolves the case (award/refund) → ledger row created, match completed or voided, dispute resolved.
- [ ] Normal match (no disconnect) → confirm score → prize payment succeeds → VOD links generated.
- [ ] Resend the same webhook event → no duplicate dispute, flag or chat note.
- [ ] Cleanup: after the match ends, subscription rows/ids for broadcasters with no other active match are cleared and deleted on Twitch; a subscription still referenced by an active match is kept.

## 7. Rollback

- [ ] Keep the legacy `twitch-eventsub` function deployed until the smoke test passes.
- [ ] If the flow blocks paid matches, redeploy the previous web app and function versions.
- [ ] Do not drop Twitch migration columns after live matches (VOD and dispute evidence lives there). To pause new links, disable the Twitch provider in Auth.
