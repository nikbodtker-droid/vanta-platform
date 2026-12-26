# VANTA Skill Arena — Supabase / PostgreSQL Backend

Production-ready schema, Row Level Security, RPCs and Edge Function stubs for the Dynamic
Platform Configurator and the Role-Based Staff & Operations Command Center.

- The React app in `src/` runs against a localStorage mock (`src/context/AppContext.tsx`) with the
  same domain model, RBAC matrix (`src/lib/rbac.ts`) and operations (`src/lib/staffOps.ts`).
  Mock ids (`dsp_1001`, `wd_7001`, `tpl_warzone_1v1_…`) are demo-only; SQL rows use `uuid` or generated
  text ids (`g_…`, `f_…`, `t_…`, `tpl_…`) except seeded games, formats and bracket templates.

## Layout

```
supabase/
├── config.toml                              # local Supabase config + per-function verify_jwt
├── seed.sql                                 # reference 39-game catalog, 110 format cards, 28 bracket templates, fees
├── migrations/
│   ├── 20261221000001_schema.sql            # tables, enums, constraints, triggers, helpers
│   ├── 20261221000002_rls.sql               # RLS policies + public-safe views
│   ├── 20261221000003_rpc.sql               # wallet, withdrawals, disputes, KYC
│   ├── 20261221000004_monetization_schema.sql # 3-bucket wallet, VIP, affiliate tables + RLS
│   ├── 20261221000005_monetization_rpc.sql  # priority spend, VIP, cashback, affiliate RPCs
│   ├── 20261221000006_match_rules_schema.sql # timers, strikes, blacklist, DQ + RLS
│   ├── 20261221000007_match_rules_rpc.sql   # false-report strike ladder + mutual cancel RPCs
│   ├── 20261221000008_match_rules_backend_parity.sql # penalize dispute actions, historical DQ/leaderboard RPCs (removed by 0020)
│   ├── 20261221000009_async_tournament_clocks.sql # 10-min auto-confirm default, async brackets, historical clocks (removed by 0020)
│   ├── 20261221000010_state_permissions_fixed_pools_geo.sql # state permission grid, guaranteed prize pools, geolocation + anti-VPN
│   ├── 20261221000011_h2h_game_format_catalog_cashback.sql # 13-title H2H catalog, Restricted Teams, join requests, VIP cashback fix
│   ├── 20261221000012_streamlined_match_rules.sql # 2-hour expiry + 100% refund, 10-min confirm fallback, no-show removal
│   ├── 20261221000013_master_game_rulebooks.sql # Master Game Rulebooks, template, preloaded Warzone + Fortnite rules, match acknowledgments
│   ├── 20261222000001_bracket_only_tournaments.sql # bracket-only tournaments: drops point systems/submissions/clocks, adds bracket columns + tournament_templates
│   ├── 20261222000002_affiliate_at_completion.sql # automatic affiliate commissions only after a referred friend finishes (H2H settled / tournament completed)
│   ├── 20261222000003_vip_instant_affiliate_unlock.sql # VIP Pass members unlock affiliate instantly on subscribe (no milestone wait)
│   ├── 20261222000004_realtime_chat.sql     # dual-layer chat: public LFG channels + moderation, private match-scoped chats, permanent system logs, realtime
│   ├── 20261222000005_pricing_defaults.sql  # pricing defaults: 10% tournament fee, $19.99/month VIP
│   ├── 20261222000006_region_restricted_hard_block.sql # hard site-wide block for 14 restricted states + VPN; Treasury settings, W-9 records, W-9 withdrawal gate
│   └── 20261223000001_master_game_catalog.sql # 39-title Master Game Catalog: 110 format cards, categories, risk tiers, disclaimers, rulebooks
└── functions/
    ├── _shared/http.ts                      # CORS, service/user clients, RBAC + audit helpers
    ├── admin-games-config/                  # Owner: 39-title Master Game Catalog, platforms, gamertag, Restricted Teams list/option
    ├── admin-h2h-formats/                   # Owner: badge + rule pills, Restricted Teams option, fee tiers, timers, tiebreakers
    ├── admin-game-rulebooks/                # Owner only: publish/delete per-game/format rulebooks, Master Default Template
    ├── admin-platform-settings/             # Owner: H2H/Tournament/ACH fees, min limits
    ├── admin-monetization/                  # Owner: VIP price/perks, cashback & affiliate rules
    ├── admin-match-rules/                   # Owner: timers + strike ladder; Manager+: strike actions
    ├── admin-tournaments/                   # Manager+Owner: create / launch / cancel
    ├── admin-withdrawals/                   # Manager+Owner: withdrawal queue (> $250 needs Owner)
    ├── admin-disputes/                      # Support/Manager/Owner: award / void / escalate
    ├── admin-staff/                         # HR+Owner: invite staff, role, suspend/reactivate
    ├── admin-kyc/                           # HR: KYC / 18+ review (Owner read-only)
    ├── admin-state-compliance/              # Owner: 51-state permission grid + geolocation audit logs
    ├── admin-tickets/                       # Support desk: resolve tickets + metrics
    ├── geo-check/                           # Any player: 100% in-house consent GPS/timezone/header check -> receipt + compliance log
    ├── admin-compliance-logs/               # Owner/Manager/HR: compliance_action_logs feed, search, CSV export
    ├── twitch-eventsub-webhook/             # public webhook: stream.offline -> disconnect flag, dispute hold, VODs
    ├── twitch-eventsub/                     # legacy webhook alias (same handler)
    ├── sync-twitch-oauth-profile/           # links Twitch Auth identity -> profiles (verified via Helix)
    ├── verify-live-ready/                   # Ready guard: both live on Twitch -> match starts + EventSub subs
    ├── generate-match-vods/                 # VOD jump links + EventSub cleanup
    ├── twitch-clips/                        # POST /helix/clips evidence -> anti_cheat_flags
    ├── gocardless-webhook/                  # ACH settlement -> wallets + ledger (idempotent)
    ├── polar-card-checkout/                 # Player: create Polar hosted checkout for a pending card hold
    └── polar-webhook/                       # Polar order.paid -> automatic card hold settlement (idempotent)
```

## Apply the migrations

Local (Supabase CLI + Docker):

```bash
supabase start
supabase db reset          # runs migrations/*.sql then seed.sql
supabase functions serve   # reads secrets from supabase/functions/.env (never commit it)
```

Hosted project:

```bash
supabase link --project-ref <project-ref> --yes
supabase db push --remote --include-seed --yes   # applies migrations/ and runs seed.sql (templates + settings)
supabase functions deploy --remote --yes --use-api   # all 23 functions; --use-api bundles without Docker
```

The migrations install `pgcrypto` in the `extensions` schema (the Supabase default) and
reference `extensions.gen_random_bytes(...)` explicitly inside functions that run with
`set search_path = public`. Per-function `verify_jwt` flags come from `supabase/config.toml`
(`false` only for `twitch-eventsub-webhook`, the legacy `twitch-eventsub` alias, `gocardless-webhook`, and `polar-webhook`); omit `--use-api`
when Docker is available.

Required function secrets (`supabase secrets set KEY=value`):

| Secret | Used by |
| --- | --- |
| `TWITCH_WEBHOOK_SECRET` | EventSub webhook HMAC verification (same secret sent when creating `stream.offline` subscriptions). Legacy alias `TWITCH_EVENTSUB_SECRET` is read as a fallback |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | App access token (`client_credentials`) + Helix for `twitch-clips`, `sync-twitch-oauth-profile`, `verify-live-ready`, `generate-match-vods` |
| `TWITCH_EVENTSUB_CALLBACK_URL` | optional: overrides the webhook callback URL (default `<SUPABASE_URL>/functions/v1/twitch-eventsub-webhook`) |
| `GOCARDLESS_WEBHOOK_SECRET` | `gocardless-webhook` `Webhook-Signature` verification |
| `GOCARDLESS_ACCESS_TOKEN` | optional: fetch payment amount/metadata from GoCardless API |
| `POLAR_ACCESS_TOKEN` | `polar-card-checkout` creates Checkout Sessions; optional order re-check in `polar-webhook` (Organization Access Token) |
| `POLAR_PRODUCT_ID` | `polar-card-checkout` product ID used for fixed-price ad-hoc deposit checkouts |
| `POLAR_WEBHOOK_SECRET` | `polar-webhook` Standard Webhooks signature verification (endpoint secret from Polar) |
| `POLAR_API_BASE` | optional: default `https://api.polar.sh/v1`; use `https://sandbox-api.polar.sh/v1` for Polar sandbox |
| `POLAR_API_VERSION` | optional: `Polar-Version` header, default `2026-10` |

### Twitch OAuth + live stream verification setup

1. Create a Twitch developer application (https://dev.twitch.tv/console/apps). Add the
   Supabase Auth callback URL `https://<project-ref>.supabase.co/auth/v1/callback` as an OAuth
   Redirect URL and copy the Client ID + Client Secret.
2. Supabase dashboard → Authentication → Providers → Twitch: enable it and paste the Client ID +
   Secret. Authentication → Settings: enable **Allow manual linking** (needed for the profile
   "Connect with Twitch" button, which calls `supabase.auth.linkIdentity({ provider: 'twitch' })`).
   Add the app origin(s) to Authentication → URL Configuration → Redirect URLs.
3. Set Edge Function secrets: `supabase secrets set TWITCH_CLIENT_ID=... TWITCH_CLIENT_SECRET=... TWITCH_WEBHOOK_SECRET=<random 32+ chars>`
   (optional `TWITCH_EVENTSUB_CALLBACK_URL` for local tunnels).
4. Apply migrations (`supabase db push --remote --include-seed --yes`) and deploy functions
   (`supabase functions deploy --remote --yes --use-api`). Migration `20261224000002_twitch_oauth_tracking.sql`
   adds the Twitch profile columns, match stream/VOD/disconnect columns, public `app_matches`
   match-room fields (stream snapshot, disconnect times, Twitch badges; VOD links, EventSub ids,
   `admin_notes`, `dispute_reason` and Twitch user ids stay out of the anon-readable view), the
   staff-only `match_twitch_review` view, and the live-check/prize-freeze guards.
   Verify before deploying with `npm run typecheck:edge` (typechecks all Edge Functions with
   `tsc -p tsconfig.edge.json`), `npm test` (focused webhook + VOD math tests using mocked Twitch
   and Supabase calls), `npm run test:db` (applies all migrations to a real PostgreSQL engine via
   PGlite and checks schema, grants, RLS, triggers and RPC guards; run `npm i --no-save
   @electric-sql/pglite` first), and a staging database.
5. Flow: player connects Twitch in the profile drawer → `sync-twitch-oauth-profile` verifies the
   identity with Twitch Helix and saves the locked Twitch ID → in a locked match either captain
   presses **Ready** → `verify-live-ready` confirms the caller is live and, when both players are
   live, starts the match and subscribes both broadcasters to `stream.offline` EventSub webhooks →
   a mid-match drop hits `twitch-eventsub-webhook`, which flags `dispute_status='flagged_disconnect'`,
   holds the match (`status='disputed'`) so automatic prize release is frozen, opens a staff dispute case
   and calls `generate-match-vods` to save clickable `?t=XhYmZs` VOD jump links. Staff review the
   side-by-side card in Console → Disputes → **Stream & VOD Review** and award/void the match.
| `APP_URL` | required for hosted card checkout: public app origin used for Polar checkout return URLs |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | provided automatically by Supabase Edge Runtime |

### Automatic card deposit settlement (Polar)

1. In Polar, create a product and set `POLAR_PRODUCT_ID`; create an Organization Access Token and
   set `POLAR_ACCESS_TOKEN`. For sandbox tests set `POLAR_API_BASE=https://sandbox-api.polar.sh/v1`.
2. Add a webhook endpoint `https://<project-ref>.supabase.co/functions/v1/polar-webhook`, subscribe
   to `order.paid`, then set its signing secret as `POLAR_WEBHOOK_SECRET`
   (`supabase secrets set POLAR_WEBHOOK_SECRET=...`).
3. Set `APP_URL=https://your-app.example` so checkout returns to
   `/wallet?card_checkout=success&reference=...` (the API refuses to create a checkout without it).
   The deposit modal and each pending card hold's **Pay card hold** button send players to Polar's
   hosted checkout. One active session is stored in `card_checkout_sessions` per hold and reused
   until Polar's 24-hour expiry, so repeat clicks cannot create multiple payable sessions.
4. Once Polar sends a verified `order.paid` event, `polar-webhook` checks the hold owner, reference,
   currency, and amount, then calls `settle_card_deposit_from_processor` (service role only) to move
   the hold into Available Cash. Duplicate deliveries are acknowledged without a second credit.
   Staff can still settle holds manually from the wallet queue.
5. Without `POLAR_ACCESS_TOKEN`, `POLAR_PRODUCT_ID`, or `APP_URL`, card checkout returns
   `CARD_PROCESSOR_NOT_CONFIGURED` / `APP_URL_NOT_CONFIGURED` and the existing pending-hold /
   staff-review path remains.

Create a **private** Storage bucket named `evidence` for dispute uploads, e.g.:

```sql
insert into storage.buckets (id, name, public) values ('evidence', 'evidence', false)
on conflict (id) do nothing;
-- Players upload to evidence/<match_id>/<auth.uid()>/...; only the uploader and staff
-- with disputes.view can read. Wire policies with storage.objects RLS before launch.
```

## Role matrix (mirrored in `src/lib/rbac.ts`, `public.has_permission()`, `_shared/http.ts`)

| Permission | Player | Support | HR | Manager | Owner |
| --- | :-: | :-: | :-: | :-: | :-: |
| Platform settings / games / formats / Master Game Rulebooks / bracket templates / fee engine | — | — | — | — | ✅ |
| Treasury (`treasury.view`, full ledger) | — | — | — | — | ✅ |
| Analytics + tournaments (create/launch/cancel) | — | — | — | ✅ | ✅ |
| Withdrawal queue (`payouts.review`) | — | — | — | ✅ (≤ threshold) | ✅ |
| High-dollar withdrawals (`payouts.high_value`, > threshold) | — | — | — | — | ✅ |
| Disputes & anti-cheat queue (`disputes.view/resolve`) | — | ✅ | — | ✅ | ✅ |
| Escalate dispute to Manager (`disputes.escalate`) | — | ✅ | — | — | — |
| Enforcement: ban / suspend cheaters | — | — | — | ✅ | ✅ |
| Staff roster (`staff.manage`) | — | — | ✅ | — | ✅ |
| KYC review (`kyc.review`) | — | — | ✅ | — | — (read-only) |
| State compliance (`compliance.view`) | — | — | ✅ | — | ✅ |
| Support tickets (`tickets.manage`) | — | ✅ | ✅ | ✅ | ✅ |
| Chat moderation (`chat.moderate`): public mutes/bans/reports + admin `[ADMIN]` room messages | — | ✅ | — | ✅ | ✅ |
| Audit log (`audit.view`) | — | — | ✅ | ✅ | ✅ |

Players can read only their own profile, wallet, ledger, matches, disputes, KYC record and
tickets. Public catalog data is exposed through `public_profiles`, `games_config`, `h2h_formats`,
`platform_settings`, `tournaments`, `tournament_templates` and `tournament_finance`. Direct PostgREST
writes to wallets, ledger, matches, config tables, registrations and tournaments
are revoked (`20261221000002_rls.sql`); every mutation runs through a `SECURITY DEFINER` RPC or
an audited `admin-*` edge function (service role).

## Tables

- `profiles` — username, role (`player|support|hr|manager|owner`), `skill_rating` (default 1000),
  wins, losses, `fair_play_score`, `kyc_status`, `state_code`, `twitch_user_id`,
  `twitch_created_at`, `linked_gamertags` (JSONB) + staff roster fields (`staff_status`, `shift`,
  `tickets_resolved`, `avg_resolution_mins`, `last_active_at`). Provisioned by `handle_new_user()`.
- `games_config` — name, slug, genre, icon, accent, cover_url, `platforms` (array: `PC`, `PlayStation`,
  `Xbox`, `Crossplay`, `PlayStation 5`, `PlayStation 4`, `Xbox Series X/S`, `PS/Xbox Controller`),
  `gamertag_label` (`Epic Games Display Name`, `EA ID`, `Activision ID`,
  `2K Account / PSN / Xbox Gamertag`, `PSN / Xbox Gamertag / MLB The Show ID` + legacy labels),
  `twitch_category_id`, `is_active` (Active/Maintenance), `queue_base`, `restricted_teams text[]`
  (banned teams list, max 20), `restricted_teams_enabled` (Owner toggle for the Additional Rules →
  Restricted Teams checkbox). 13 titles pre-loaded by 0011: Battlefield 6, Fortnite, CoD: Black Ops 7,
  COD: Warzone, COD: Modern Warfare 4, Madden NFL 27, EA Sports College Football 27, NBA 2K27,
  NBA 2K26, EA FC 27, EA FC 26, MLB The Show 26, MLB The Show 25.
- `h2h_formats` — game_id, name, `badge` (card badge pill, ≤ 24 chars), `rule_pills text[]` (≤ 8 pills,
  e.g. `Most kills wins`, `First to 6 wins`, `5 min quarters`, `Hall Of Fame`), `supports_restricted_teams`,
  `sort_order`, team_size, score_type (`kill_race|direct`), `rules_markdown`, description, `tiebreaker`,
  `tiebreakers[]`, `platform_fee_pct` (default 10.0), `entry_fee_tiers` ($5–$500, max 6),
  `match_timer_mins` (120), `confirm_timer_mins` (30), `dispute_window_mins` (10),
  `party_up_instructions`, `is_active`. 48 format cards pre-loaded (Fortnite ×6 1v1 + ×6 2v2, Warzone
  ×2 1v1 + ×2 2v2, Battlefield 6 ×2 1v1 + ×2 2v2, MLB The Show 26/25 ×6 each, NBA 2K27/2K26 ×3 each,
  Madden 27, College Football 27, EA FC 27/26 ×2 each, Black Ops 7 & Modern Warfare 4 ×1 each).
  Battle Royale H2H cards are Kill Races (No fill for 1v1, Quads (No fill) + combined kills for 2v2).
- `tournament_templates` — Tournament Builder bracket templates (`game_id`, `bracket_mode`
  `1v1|2v2`, `format_card`, `bracket_size` max capacity `2–10000`, `prize_structure`
  `dynamic|guaranteed`, `payout_split`, `is_active`). 24 templates are seeded: 6 Battle Royale
  1v1/2v2 and 18 1v1 Sports/Gunfight templates. The bracket starts with all registered teams
  at the scheduled start date/time; capacity is only a maximum.
- `platform_settings` — single row: `h2h_fee_pct` 10, `tournament_fee_pct` 10, `ach_fee_pct` 0.5,
  `ach_fee_cap` 5, `min_deposit` 10, `min_withdrawal` 10, `free_monthly_withdrawals` 1,
  `extra_withdrawal_fee` 1.5, `max_deposit` 5000, `high_dollar_payout_threshold` 250.
- `wallets` — `play_credits_balance` (non-withdrawable cashback/bonus, always spent first),
  `available_balance` (withdrawable, spent second), `pending_ach_balance`, `locked_escrow_balance`,
  monthly withdrawal counter.
- `ledger_transactions` — append-only, `type` in `deposit_gocardless`, `ach_fee`, `entry_lock`,
  `prize_payout`, `platform_fee`, `withdrawal_request`, `withdrawal_payout`, `refund`,
  `adjustment`, `vip_subscription`, `vip_cashback`, `affiliate_commission`; unique
  `(type, reference)` idempotency; trigger blocks UPDATE/DELETE except `pending → posted/voided`.
- `monetization_settings` — single row (Owner-edited via `admin-monetization`): `tier_name`,
  `price_monthly` (19.99), `vip_active`, `cashback_pct` (2.0), `cashback_bucket`
  (`play_credits|available_cash`), `vip_free_withdrawals_unlimited`, `vip_free_withdrawals`,
  `vip_affiliate_bucket`, `standard_affiliate_bucket`, `affiliate_unlock_h2h` (10),
  `affiliate_unlock_tournaments` (1), `affiliate_commission_pct` (2.0), `perks` (JSONB array ≤ 12).
- `vip_memberships` — one row per profile: `status` (`inactive|active|cancelled`), `plan_name`,
  `price_monthly`, `started_at`, `renews_at`, `canceled_at`, `cashback_earned`. Existing active
  VIPs keep perks while `vip_active = false`; pausing only blocks new subscriptions.
- `affiliate_accounts` (unique `referral_code` `VANTA-XXXXXX`), `referrals` (referred friends,
  `same_ip_flag`, `paid_h2h_count`, `paid_tournament_count`, `commission_earned`; unique friend),
  `affiliate_commissions` (credited AND blocked audit rows with `source`, `reference`,
  `base_amount`, `commission_pct`, `amount`, `bucket`, `status`, `reason`).
- `tournament_registrations.spend_split` and `matches.player_a_spend` / `player_b_spend` store
  the exact `{ play_credits, cash }` split used for entry, so refunds restore Play Credits to
  Play Credits and cash to Available Cash. `tournaments.entry_fee` allows `$0` (free entry).
- `tournaments` (Win-and-Advance Single Elimination only, `format = 'single_elimination'`),
  `tournament_registrations`, and `tournament_templates` (Tournament Builder bracket templates:
  `game_id`, `bracket_mode` `1v1|2v2`, `format_card`, `bracket_size` max capacity `2–10000`,
  `prize_structure` `dynamic|guaranteed`, `payout_split` 1–10 places). `tournaments` carries
  `bracket_mode`, `format_card`, `bracket_size`, `bracket` JSONB match state and `payouts`.
  `prize_pool_mode` (`dynamic|guaranteed`) and `guaranteed_prize_pool` (fixed $X, required for
  guaranteed events; guaranteed events are always free to enter with `entry_fee = 0` and the
  platform funds the full pool) come from 0010 and 0020. Battle Royale titles
  (Warzone, Fortnite, Battlefield 6) run 1v1 Solo or 2v2 Duo Team Kill-Race brackets; Sports and
  1v1 Gunfight titles run direct 1v1 brackets.
- `state_mode_permissions` (0010) — one row per state + D.C. (51 rows): `state_code`,
  `state_name`, `paid_h2h`, `dynamic_paid_tournaments`, `guaranteed_paid_tournaments`,
  `free_tournaments`. Defaults: AZ, AR, CT, DE, FL, HI, IN, LA, MD, MS, MT, SC, SD, TN
  are **Region Restricted** — all four modes OFF, so 0006 hard-blocks the entire site;
  the other 36 states + D.C. (including Alabama) have all four modes ON. The Owner can flip
  any state ON/OFF with one click via `admin-state-compliance` (or individual modes).
- `geolocation_logs` (0010) — append-only audit of every check: `user_id`, `detected_state`,
  `vpn_flag`, `allowed`, `action`, `ip_state`, `gps_state`, `gps_mismatch`, `vpn_reason`,
  `source`, `ip_hash`, `reason`, `created_at` plus a generated `"timestamp"` alias of
  `created_at` for audit readers. Trigger blocks UPDATE/DELETE; readable by the
  player (own rows) and HR / compliance / audit staff.
- `matches` — `open → ready_check → live → score_reported → disputed → completed | voided | cancelled | expired`. Timer/mutual-cancel columns: `cancel_requested_by_a`, `cancel_requested_by_b`, `cancelled_at`, `expired_at`, `expiration_refund` (0012; 100% entry refund when an unplayed live match reaches 00:00:00 with no score). 0011 adds `format_badge`, `format_rules text[]`, `restricted_teams text[]` and `approval_required` (open challenge that needs creator approval). 0012 removes the legacy check-in, no-show claim, abandonment fee and SR deduction columns.
- `match_join_requests` (0011) — open challenge approval workflow: `match_id`, `challenge_id`,
  `requester_id`, `creator_id`, `status` (`pending|approved|declined`), `reason`, `decided_at`,
  `decided_by`. At most one pending request per (challenge, requester) and per (match, requester).
  RLS: requester, creator and disputes/overview staff can SELECT; writes are revoked from clients
  (handled server-side). Joiner's entry fee stays unlocked until the creator approves.
- `match_rules_settings` — single row (Owner-edited via `admin-match-rules`): `match_expiration_mins`
  (120 = 2 hours / 02:00:00), `score_confirm_mins` (10 = silent-opponent fallback only),
  `dispute_evidence_mins` (10), asynchronous bracket toggle (zero-wait advancement + 10-minute
  silent-opponent auto-confirm fallback), `strike_tiers` (JSONB array 1–10 of `{ id, fineType: fixed|percent, fineValue, srDeduction,
  action: warning|suspend_24h|suspend_3d|suspend_7d|ban }`, default 3 tiers: $5 / -25 SR / warning,
  $25 / -50 SR / 3-day suspension, 100% / -100 SR / ban + blacklist).
- `profiles` additions (0006, cleaned in 0012) — `account_status` (`active|suspended|banned`),
  `false_report_strikes`, `suspended_until`, `banned_at`. `ledger_transactions.type` adds
  `false_report_penalty` and `ban_forfeiture`; `disputes.resolution` adds `award_a_penalize_b`
  and `award_b_penalize_a`.
- `strikes` — immutable false-report strike ledger (`kind`: `false_report` only, tier snapshot,
  `fine_charged`, `forfeited`, `sr_deduction`, `action`, `suspension_days`, `suspended_until`,
  `banned`, `blacklist` JSONB, match/dispute/tournament links, unique idempotency
  `(kind, user_id, reference)`). 0012 removes all `no_show` strikes.
- `master_rulebook_template` (0013) — singleton Owner-edited fallback rulebook (`sections` JSONB array of
  `{ id, title, content, key? }` with markdown-lite text, `version`, `updated_by`). Shown in every match room for
  games/formats without a custom rulebook; supports `{{game}}`, `{{format}}`, `{{tiebreaker}}` tokens.
- `game_rulebooks` (0013) — Owner-published rulebooks keyed by scope id (`${game_id}::all` = game master
  for all formats, `${game_id}::${format_name}` = optional format override): `game_id`, `format_name`,
  `sections` JSONB, `version`, `source` (`preloaded|template|custom`), `published_at`, `published_by`.
  Resolution order: format override → game master → Master Default Template. Preloaded exact COD: Warzone
  and Fortnite rulebooks. `matches.rules_ack_key` / `rules_ack_at` persist the player's
  "I Have Read & Agree to Game Rules" acknowledgment per rulebook version (`${rulebook_id}@v${version}@${scope_kind}`).
  `live_game_rulebooks` resolves the live rulebook per game format. Public read-only; writes only
  via Owner-only `admin-game-rulebooks` with `rulebook.publish` / `rulebook.delete` /
  `rulebook.template.publish` entries in `staff_audit_logs`.
- `ban_blacklist` — `user_id`, `gamertags[]`, `twitch_id`, `payout_handles[]`, `strike_id`.
- `tournaments` (0006) — `cancelled_before_start` and `cancellation_refund_pct`.
- `disputes` — parties, reason, details, VOD URL + timestamp, `evidence_files` JSONB, `messages`
  JSONB chat log, `flagged_signals`, resolution + note + resolver.
- `anti_cheat_flags` — `stream_offline`, `deleted_vod`, `new_account`, `clip_created`,
  `clip_missing`, `duplicate_device`; source `twitch_eventsub|helix_api|system`; clip URL;
  unique `twitch_event_id` for duplicate EventSub deliveries.
- `matches` Twitch columns (20261224000002): `match_started_at`, `match_ended_at`, `p1_/p2_twitch_user_id`,
  `p1_/p2_stream_id`, `p1_/p2_stream_started_at`, `p1_/p2_game_name`, `p1_/p2_stream_title`,
  `p1_/p2_vod_url`, `p1_/p2_vod_start_timestamp`, `p1_/p2_vod_end_timestamp`, `p1_/p2_vod_duration`,
  `p1_/p2_has_muted_audio`, `p1_/p2_eventsub_id`, `p1_/p2_disconnected_at`, `dispute_status`
  (`none|open|flagged_disconnect|resolved`), `dispute_reason`, `admin_notes`.
- `profiles` Twitch columns: `twitch_user_id` (unique, service-role write only), `twitch_username`,
  `twitch_avatar_url`, `twitch_broadcaster_type`, `twitch_account_created_at` (kept in sync with legacy
  `twitch_created_at`).
- `withdrawals` — PayPal/Venmo requests: `pending_review → pending_owner_approval → approved →
  paid | rejected`.
- `kyc_records`, `support_tickets`, `geo_block_rules`, `geo_blocks` — HR / compliance / support desk.
- `staff_audit_logs` — `actor_id`, `actor_name`, `actor_role`, `action_type`, `target_table`,
  `target_id`, `summary`, `reason`, `before_state` (JSONB), `after_state` (JSONB), `created_at`.
  UPDATE/DELETE are blocked by trigger `staff_audit_logs_no_update_delete`; clients have no write
  grant or policy — only `SECURITY DEFINER` RPCs and service-role edge functions append.

## Dynamic pool formula

```sql
-- entrants * entry_fee * (1 - fee_pct)
select public.calc_tournament_prize_pool('<tournament-id>');
select * from public.tournament_finance;  -- entrants, gross_entries, fee_pct, platform_fee, prize_pool
```

`fee_pct` is read live from `platform_settings.tournament_fee_pct`, so changing the Tournament
Platform Fee immediately recalculates every pool and prize breakdown.

```sql
-- Guaranteed Fixed Prize Pool (prize_pool_mode = 'guaranteed', entry_fee = 0, platform-funded)
select prize_pool, dynamic_pool, platform_top_up, prize_pool_mode, guaranteed_prize_pool
from public.tournament_finance;
-- prize_pool     = guaranteed_prize_pool ($X, paid regardless of entrants)
-- dynamic_pool   = entrants * entry_fee * (1 - fee_pct/100)
-- platform_top_up = greatest(0, prize_pool - dynamic_pool)
```

`calc_tournament_prize_pool(id)` returns the fixed $X for guaranteed events and the dynamic
share otherwise; `platform_top_up` shows the shortfall the platform covers.

## RPCs (`20261221000003_rpc.sql`)

| Function | Who | Purpose |
| --- | --- | --- |
| `register_for_tournament(tournament_id)` | Player | Locks entry fee into escrow, writes `entry_lock` ledger row |
| `request_withdrawal(method, destination, amount)` | Player | Validates minimum, free monthly allowance + extra fee, debits wallet, queues `pending_review` |
| `review_withdrawal(id, action, reason)` | Manager/Owner | `approve`, `send_to_owner`, `reject`, `mark_paid`; enforces Owner approval above `high_dollar_payout_threshold`; audits |
| `resolve_dispute(id, action, reason)` | Support (open) / Manager+Owner (escalated override) | `award_a`, `award_b`, `void_refund`, `escalate`; settles wallets/ledger safely and audits |
| `review_kyc(id, decision, note)` | HR | Blocks approval only if age < 18 (since 0010 state residence never blocks signup/KYC/free play); audits |
| `resolve_support_ticket(id, note)` | Support/HR/Manager/Owner | Resolves ticket, increments `tickets_resolved`, audits |

## Monetization RPCs (`20261221000005_monetization_rpc.sql`)

| Function | Who | Purpose |
| --- | --- | --- |
| `register_for_tournament(tournament_id)` (replaced 0021) | Player | Spends Play Credits first, then Available Cash; stores `spend_split`; paid entries ($0 excluded) earn VIP cashback. Affiliate commission is **not** paid at signup — it is calculated automatically when the referred friend finishes and the tournament completes. |
| `lock_h2h_entry(match_id)` | Player | Joins an open paid H2H match with the same priority spend and stores `player_b_spend` |
| `subscribe_vip()` | Player | Bills `price_monthly` from Available Cash only (Play Credits cannot pay), activates VIP; rejects when `vip_active = false` |
| `cancel_vip()` | Player | Ends perks immediately (`status = cancelled`), no refund |
| `request_withdrawal(method, destination, amount)` (replaced) | Player | VIP-aware free allowance: unlimited or `vip_free_withdrawals` for active VIPs, `free_monthly_withdrawals` for Standard; only Available Cash is withdrawable |
| `settle_h2h_match(match_id, winner_id)` | Service role / backend | Winner prize → Available Cash, platform-fee ledger row, VIP cashback for both players on paid entries, and automatic affiliate commissions for referred players once the paid match score is final |
| `settle_tournament_affiliate_commissions(tournament_id)` (0021) | Service role / trigger | Pays referrers automatically for paid completed tournaments (`status = 'completed'`). Idempotent; fired by the `tournaments_affiliate_on_complete` trigger when a tournament finishes. |
| `refund_entry_split(user, amount, split, reference, title, detail, escrow_amount)` | Service role / backend | Restores the original split: Play Credits portion → `play_credits_balance`, cash portion → `available_balance`; idempotent per reference |
| `clawback_tournament_rewards(tournament_id, user)` | Service role / backend | On tournament cancel: reverses the VIP cashback credited on that entry (same bucket, `adjustment` ledger row) and reverses any affiliate commission paid for it (`status = reversed`, counters/totals reduced) |
| `claim_referral(code, signup_ip, device_hash)` | Player | Attaches the caller to a referrer's `VANTA-…` code; blocks self-referral and duplicate claims; sets `same_ip_flag` when the signup shares an IP/device hash with an existing friend of that referrer |
| Internal: `grant_vip_cashback(...)`, `pay_affiliate_commission(...)`, `affiliate_unlocked(...)`, `affiliate_bucket_for(...)`, `free_withdrawal_allowance(...)`, `is_vip_active(...)` | RPCs / service role | **VIP cashback (fixed in 0011):** `grant_vip_cashback` uses the player's own entry fee as the base for H2H (NOT the prize pool) — `least(entry × cashback_pct, entry × h2h_fee_pct)` — so at 2% cashback / 10% H2H fee each VIP player earns `2% × their entry fee` (e.g. $25 entry → $0.50) and the platform retains 8% net. Tournament cashback stays `entry × tournament_fee_pct` capped. Commissions: 2% on paid H2H prize pool / paid tournament entry, credited to the referrer's tier bucket (Standard → Play Credits, VIP → Available Cash); blocked rows (`$0`) are logged for same-IP/self-referrals and locked referrers; free-entry events are skipped and never earn commission. Unlock = active VIP Pass subscription (instant) OR 10 paid H2H matches OR 1 paid tournament entry. |

## Match Rules, Timers & Penalty RPCs (`20261221000007_match_rules_rpc.sql`, simplified by `20261221000012_streamlined_match_rules.sql`)

| Function | Who | Purpose |
| --- | --- | --- |
| `apply_false_report_strike(user, match?, dispute?, tournament?, reference?, reason, actor?, role?)` | Service role (`admin-match-rules`, trusted settlement code) | Reads the live `strike_tiers` ladder, uses the player's strike count to pick the tier (clamped to the last tier), debits the fine Available Cash first then Play Credits, logs `false_report_penalty` (and `ban_forfeiture` for ban tiers' remaining balance), applies `-SR`, sets `account_status`/`suspended_until`/`banned_at`, writes `strikes` + `ban_blacklist` (linked gamertags, Twitch ID, withdrawal handles). Idempotent per `(kind, user_id, reference)`. |
| `expire_unplayed_match(match, actor?, role?)` (0012) | Service role (cron / `admin-match-rules`) | For a `live` match past `match_deadline` with NO score on file: marks `expired`, stores `expiration_refund = entry_fee`, refunds 100% of each entry to its original `{ play_credits, cash }` split via `refund_entry_split`, logs `Match Expired (Unplayed) — 100% Refund`, keeps `$0` platform fee and applies no Skill Rating penalty. A match with a score on file is never expired or refunded. Idempotent via row lock + unique ledger reference. |
| `cancel_h2h_mutual(match)` | Player (`auth.uid()`) | Flips the caller's `cancel_requested_by_a/b`; when both are true cancels the match and refunds both entries 100% with $0 fee (`mutual-cancel:<match>:<user>` references). |

Backend parity (`20261221000008_match_rules_backend_parity.sql`): `resolve_dispute` is replaced to accept `award_a_penalize_b` and `award_b_penalize_a` (same settlement as `award_a`/`award_b`, then `apply_false_report_strike` on the losing false reporter with `dispute:<id>` reference and a `penalty` snapshot in the audit row's `after_state`).

## Bracket-only tournaments & async advancement (`20261222000001_bracket_only_tournaments.sql`)

- 100% of tournaments run as **Win-and-Advance Single-Elimination brackets** (`8`, `16`, `32` or `64` entrants/teams). `tournament_format` contains only `single_elimination`.
- Point-system tournaments were removed: `point_systems`, `tournament_submissions`, `tournaments.point_system_id`, Kills + Placement scoring, placement bonuses, Best-of-3 windows, the 35-minute submission grace buffer, the final leaderboard audit timer and the point-system RPCs (`calc_game_points`, `calc_placement_bonus`, `submit_tournament_result`, `get_tournament_leaderboard`, `lock_tournament_leaderboard`, `disqualify_tournament_*`) are gone.
- `match_rules_settings` keeps only `match_expiration_mins`, `score_confirm_mins` (10-minute silent-opponent auto-confirm fallback), `dispute_evidence_mins`, `async_bracket_advancement` and `strike_tiers`.
- `tournaments` adds `bracket_mode` (`1v1|2v2`), `format_card`, `bracket_size` (max team capacity `2–10000`) and keeps `bracket` JSONB match state, `payouts`, `bracket_locked_at`, `awards`, `finalized_at`, `rewards_released_at` and podium names. Battle Royale titles (COD: Warzone, Fortnite, Battlefield 6) run 1v1 Solo or 2v2 Duo Team Kill-Race brackets; Sports and 1v1 Gunfight titles run direct 1v1 brackets.
- `tournament_templates` stores Tournament Builder bracket templates: game, bracket mode, format card, max team capacity, prize structure (`dynamic|guaranteed`), top-place prize split and active visibility. `admin-tournaments` creates events from these templates. Scheduled events auto-start at `starts_at` with all registered teams (minimum 2; fewer than 2 auto-cancels with a 100% refund of any paid entry), and guaranteed templates force free `$0` entry.
- Zero-wait advancement: matching/mutual score confirmation settles the round instantly; the silent-opponent fallback auto-confirms at `00:00` after 10 minutes. The live React demo runs this in `src/lib/tournamentEngine.ts`; `resolve_dispute` links bracket disputes through `disputes.tournament_id` + `bracket_match_id`.

## Per-state mode permissions, guaranteed pools & geolocation / anti-VPN (`20261221000010_state_permissions_fixed_pools_geo.sql`)

- **State permissions grid:** `state_mode_permissions` has 51 seeded rows. `public.state_mode_allowed(state, mode)`
  evaluates `paid_h2h`, `dynamic_paid_tournaments`, `guaranteed_paid_tournaments` and `free_tournaments`;
  unknown states deny every mode (fail closed, updated in 0006). The Owner reads/updates the grid through
  `admin-state-compliance` (audited as `state_compliance.update` with full before/after snapshots).
- **Guaranteed Fixed Prize Pool:** `tournaments.prize_pool_mode` + `guaranteed_prize_pool` with check
  constraints (guaranteed requires `entry_fee = 0` and $1–$1,000,000; 0020 relaxes the free-entry
  rule). `calc_tournament_prize_pool`
  returns the fixed $X for guaranteed events; the `tournament_finance` view appends `prize_pool_mode`,
  `guaranteed_prize_pool`, `dynamic_pool` and `platform_top_up` (shortfall covered by the platform).
  The frontend engine mirrors this in `src/lib/fees.ts` (`tournamentFinanceFor`).
- **Dual location + anti-VPN:** `geo-check` performs the server-side IP lookup (IPQualityScore-compatible:
  VPN, proxy, Tor, datacenter/hosting detection), optional HTML5 GPS nearest-state cross-check (`gps`),
  evaluates the caller's state permissions and writes one `geolocation_logs` row per check. Call it on login
  and before every paid action: Deposit, Create / Accept Paid H2H, Enter Paid Tournament. State eligibility
  comes only from the server-side IP lookup; device GPS is a cross-check that can block on an IP/GPS
  mismatch but can never self-assert a state. **Hard site-wide block (0006):** any VPN / proxy / datacenter IP
  or a state with all four modes OFF returns `allowed: false`, `title: "Region Restricted"`,
  `site_blocked: true` for every kind (login, deposit, paid and free actions). Exact copy: VPN — *"VPN or
  Proxy Detected — Please disable your VPN or proxy to access VANTA Skill Arena."*; restricted state —
  *"VANTA Skill Arena is not currently available in [State Name]. Access will unlock automatically if/when
  your state is enabled."* If the provider is unset or unreachable, or the IP does not resolve to a U.S.
  state, every action fails closed (`unverified`) and the attempt is still logged.
- **Backend enforcement:** `public.assert_paid_action_allowed(user_id, kind, pool_mode)` is called inside
  `register_for_tournament` (kind `free_tournament` for $0 events, else `paid_tournament` with the tournament's
  `prize_pool_mode`) and `lock_h2h_entry` (kind `paid_h2h`). For paid kinds it requires a clean check row from
  the last 10 minutes with `vpn_flag = false`, no GPS/IP mismatch and a resolved state, then checks the matching
  state permission; it raises `VPN_DETECTED`, `GEO_CHECK_REQUIRED`, `GEO_MISMATCH` or `STATE_MODE_LOCKED`
  (mapped to HTTP 403 by `rpcError`). Paid deposit endpoints must call `geo-check` and
  `assert_paid_action_allowed(user, 'deposit')` before creating the GoCardless mandate.
- **Audit log helpers:** `public.log_geolocation_check(...)` (service_role) appends one row and returns its id;
  `geolocation_logs` is append-only (trigger `geolocation_logs_immutable`).
- **KYC:** `review_kyc` no longer blocks on state residence (18+ check only); the legacy five-state
  `geo_block_rules` rows are deactivated in favor of the granular permission grid.

## Region Restricted hard block, Treasury & W-9 withdrawal gate (`20261222000006_region_restricted_hard_block.sql`)

- **Hard site-wide block:** the 14 restricted states (AZ, AR, CT, DE, FL, HI, IN, LA, MD, MS, MT, SC, SD, TN)
  are updated to all four modes OFF. `state_mode_allowed` now returns `false` for unknown states, and
  `assert_paid_action_allowed` blocks every kind — including free tournaments — on a VPN/proxy flag, a
  missing/expired geolocation check, an unverified state or a fully OFF state (`REGION_RESTRICTED`).
- **Treasury & CPA Tax tables:** `treasury_settings` (single row: `w9_threshold` default $600, editable
  $100–$10,000; `payout_api_fee` default $0.25; `vip_subscribers` baseline 18) and `w9_records` (digital
  Form W-9: legal name, address, only the last 4 digits of SSN/EIN, entity type, tax year, unique per user
  per year; clients can only read their own row or staff with owner/manager role).
- **W-9 gate:** `tax_year_net_winnings()` (calendar-year posted `prize_payout` minus cash portion of
  `entry_lock`) and `tax_year_affiliate_commissions()` feed `w9_required_for_payout()`. `review_withdrawal`
  now raises `W9_REQUIRED` on `approve` and `mark_paid` when the player has reached the threshold and has no
  valid Form W-9 for the current tax year. Submission, `send_to_owner` and `reject` remain available.
- **Pricing defaults (`20261222000005_pricing_defaults.sql`):** `platform_settings.tournament_fee_pct`
  default 10% (was 20%) and `monetization_settings.price_monthly` default $19.99 (was $9.99); existing rows
  still on the old defaults are migrated.

## H2H game/format catalog, Restricted Teams, open-challenge approvals & VIP cashback (`20261221000011_h2h_game_format_catalog_cashback.sql`)

- **13-title catalog pre-load:** Battlefield 6, Fortnite, CoD: Black Ops 7, COD: Warzone, COD: Modern Warfare 4,
  Madden NFL 27, EA Sports College Football 27, NBA 2K27, NBA 2K26, EA FC 27, EA FC 26, MLB The Show 26 and
  MLB The Show 25 — 48 format cards with badge + rule pills (including Battle Royale 2v2 Duo
  Kill-Race cards), and Restricted Teams (`Oklahoma City Thunder`, `San Antonio Spurs`) enabled on both
  NBA 2K titles. Legacy reference formats/titles from the old seed are removed (or deactivated when
  referenced by a tournament). Mirrors `src/data/gameCatalog.ts`; `seed.sql` carries the same rows.
- **Owner Game & H2H Format Builder:** `admin-games-config` edits the Restricted Teams banned list and
  the checkbox availability toggle on any sports title (turning the game option ON automatically makes every
  `Regular teams…` format card offer the checkbox); `admin-h2h-formats` edits badge pills, rule pills
  (win conditions, modes, quarter/half/inning lengths, difficulty/defending, Park sizes) and whether a
  format shows the Restricted Teams checkbox. Every save writes `staff_audit_logs` with before/after
  snapshots and a reason.
- **Additional Rules → Restricted Teams:** when a format has `supports_restricted_teams = true`
  (NBA 2K27/2K26 `Regular teams`), the game has `restricted_teams_enabled = true` and the list is
  non-empty, H2H Match Setup shows the optional checkbox with the banned-team list. When checked,
  `matches.restricted_teams` is populated so Challenge cards and the Live Match Room show the
  `Restricted Teams` badge and banned-team note.
- **Matchmaking vs. Challenge + Open challenge approval:** `matches.approval_required = true` marks an
  open challenge whose creator must approve the joining opponent. Joiners create a `match_join_requests`
  row (`pending`, no entry fee locked); the creator reviews the joiner's Scouting Card and approves
  (`approved` → fees lock, match starts) or declines (`declined` with optional reason, challenge stays
  open). The sandbox demo mirrors this in `src/context/AppContext.tsx`; SQL writes are service-role only.
- **VIP Play-Through Cashback fix:** `grant_vip_cashback` now computes H2H cashback as
  `least(entry_fee × h2h_fee_pct, entry_fee × cashback_pct)` — 2% × the player's own entry fee, capped at
  the 10% H2H cut, so the platform retains 8% net. `p_pot` stays in the signature for compatibility but
  is no longer used as the H2H base. Mirrors `src/lib/monetization.ts` (`h2hVipCashback`).

## Master Game Catalog (`20261223000001_master_game_catalog.sql`)

Replaces the 13-title catalog created by 0011 with the 39-title Master Game Catalog (7 categories,
110 format cards, 28 bracket templates): new `games_config.category`, `risk_tier` (1 = Standard-Risk,
2 = Moderate-Risk with the non-affiliation `disclaimer`) and expanded `gamertag_label` check list,
refreshed preloaded Warzone/Fortnite rulebooks, and removal of the stale point-system seed SQL
(`point_systems` was dropped by `20261222000001`).

## Real-time chat (`20261222000004_realtime_chat.sql`)

Mirrors the local mock in `src/lib/chat.ts`, `src/pages/ChatPage.tsx`, `src/components/MatchChat.tsx` and
`src/admin/ChatModerationModule.tsx`.

- **Layer 1 — public per-game Master LFG channels.** Channels are derived from active rows in
  `games_config` through the `public_chat_channels` view (`<slug>-chat`, live `online_count` from
  `chat_presence`). `public_chat_messages` stores text messages and structured LFG `jsonb` cards
  (`id, kind, format, input, wagerLabel, entryFee, status, creatorId, creatorName, targetName, filledBy,
  filledAt, matchId`). `public_chat_mutes`, `public_chat_bans` and `public_chat_reports` back the
  moderation queue.
  - `send_public_chat_message(game_id, body)` enforces the 3-second slow mode (advisory lock per user),
    blocks external links, CashApp / Venmo / PayPal handles and competitor site names, and rejects muted
    or banned users. Limit: 400 characters.
  - `post_lfg_card(...)` validates the post type, input, entry tier and target; challenges must use an
    active `h2h_formats` row for that game. Paid match cards also run `assert_paid_action_allowed` for the
    creator. `accept_lfg_challenge(message_id)` creates a real H2H match and enforces the paid-match
    invariant: the creator's eligibility (latest geo record: no VPN/GPS mismatch, state allows `paid_h2h`)
    and wallet balance are checked, the creator's entry is locked (Play Credits first, then Available Cash,
    with an `entry_lock` ledger row and `player_a_spend`), and the joiner is locked through
    `lock_h2h_entry` (`player_b_spend`). Both sides are funded before the match opens; any failure rolls
    the whole transaction back. Free practice challenges (`entry_fee = 0`) skip ledger rows and unlock
    both sides directly. The card is marked `filled` and returns `{ match_id, room_key }`. Banned authors'
    cards cannot be posted or accepted. `join_lfg_squad(message_id)` marks a squad card `filled`. Only the
    tagged `targetName` can accept a direct challenge.
  - `report_public_chat_message`, `moderate_public_chat` (`mute`, `ban`, `unmute`, `unban`,
    `resolve_report`, `dismiss_report`) and `touch_chat_presence` complete the layer. Mutes/bans apply to
    public game chats only; private match rooms keep working for the players.
- **Layer 2 — private match-scoped chats.** `match_chat_messages` is keyed by
  `room_key = 'h2h:<match_uuid>'` or `'tournament:<tournament_id>:<bracket_match_id>'`.
  `can_access_match_chat(room_key)` allows only the two competing players and staff with
  `chat.moderate`; it backs both `match_chat_messages` and `match_chat_admin_flags` SELECT policies.
  - `send_match_chat_message(room_key, body, proof_url, proof_storage_path)` checks the room status:
    `in_progress` (players: text, lobby codes, Twitch/YouTube proof links, stored proof images),
    `disputed` (players plus Admins, and staff messages are stored with `sender_role = 'admin'` so the
    UI renders `[ADMIN]`), and `completed` / `voided` / `cancelled` (raises the exact banner text
    `This match has ended. Chat is closed and read-only.`). A forfeited match is stored as `voided` or
    `cancelled` in `match_status`. Validation enforces the 600-character cap and Twitch/YouTube-only
    proof hosts.
  - There are no INSERT / UPDATE / DELETE grants or policies on `match_chat_messages`: messages cannot be
    edited or deleted, and writes go through `send_match_chat_message` or the trigger functions.
  - Triggers `matches_chat_system_events` and `tournaments_chat_system_events` auto-append centered system
    messages (`Match started`, score submitted, `Dispute opened — Admin notified`, `Match completed`,
    cancellation) and open admin flags when a match or bracket round becomes disputed.
  - `flag_match_chat_for_admin` implements **Call Admin / Dispute** (one active flag per room, system
    message `Admin requested by … — support notified.`); `resolve_match_chat_flag` lets staff close it.
    `match_chat_room_status(room_key)` returns `'missing'` unless the caller can access that room.
  - Staff in the mock can deep-link to a tournament room with `/tournaments/<id>?match=<bracketMatchId>`
    (used by the active-rooms dock and the Chat Moderation flag queue); non-user bracket rooms open only
    for `chat.moderate` staff and only in `disputed` or `completed` state.
- **Realtime and storage.** All chat tables are added to the `supabase_realtime` publication. Proof
  screenshots can be uploaded to the private `match-evidence` bucket (`proof_storage_path`) using the
  object path `<room_key>/<filename>` (for example `h2h:<match-uuid>/proof.png`).
  `match_evidence_select` allows reads through `can_access_match_chat`; `match_evidence_insert` allows
  uploads only while the room is `in_progress` or `disputed`. There are no UPDATE/DELETE policies, so
  evidence is append-only. The local mock stores proof images as data URLs, keeps chat under
  `AppDatabase.chat`, and keeps private rooms in `chat.privateMessages[roomKey]`; run
  `supabase db push` for server parity.

## Edge function API

All `admin-*` functions: JSON body, `Authorization: Bearer <user access token>`, required
`reason` (3+ chars, stored in the audit log). Errors: `{ "error": "CODE", "message"?: "..." }`.

| Function | Methods | Notes |
| --- | --- | --- |
| `admin-games-config` | GET, POST, PATCH, DELETE | Owner only; 8 platforms (incl. `PlayStation 5`, `PlayStation 4`, `Xbox Series X/S`, `PS/Xbox Controller`), 9 gamertag labels, `restricted_teams` (≤ 20 names, ≤ 40 chars each) + `restricted_teams_enabled` toggle; maintenance via `is_active: false`; audit summary lists Restricted Teams changes |
| `admin-h2h-formats` | GET, POST, PATCH, DELETE | Owner only; `badge` (≤ 24 chars), `rule_pills` (≤ 8, ≤ 40 chars each), `supports_restricted_teams`, `sort_order` (0–999), tiers $5–$500 and timers; GET ordered by game, sort_order, name; audit summary lists badge, pills and Restricted Teams option |
| `admin-platform-settings` | GET, PATCH | Owner only; range-checked fee & wallet controls |
| `admin-monetization` | GET, PATCH | Owner only; VIP price/tier/active toggle, cashback % + bucket, VIP withdrawals, affiliate unlock thresholds, commission % + buckets, perks builder; audits before/after snapshots |
| `admin-match-rules` | GET, PATCH, POST | Owner only for `GET` and rules saves (`PATCH`/`POST` without `action`): validates the active timer/tournament inputs (`match_expiration_mins` 5–720, `score_confirm_mins` 1–60, `dispute_evidence_mins` 1–120), the `async_bracket_advancement` boolean and the 1–10 tier false-report strike ladder, writes `rules.update` audit rows with before/after snapshots + timestamps. Manager/Owner actions (`POST` + `reason`): `{ action: "apply_false_report_strike", user_id, match_id?, dispute_id?, tournament_id?, reference? }` and `{ action: "expire_match", match_id }` → call `apply_false_report_strike` (0007) and `expire_unplayed_match` (0012, 100% refund / $0 fee / no SR penalty, skipped when a score is on file) and audit `strike.false_report`, `match.expire` |
| `geo-check` | POST | Any authenticated player with `consent_given: true` (403 otherwise). Body `{ latitude, longitude, accuracy, timezone, consent_given, action?, kind?, pool_mode? }`; 100% in-house memory-only check: accuracy ≤ 2500 m, embedded US state polygon ray-casting, IANA timezone cross-check, optional hosting headers (`cf-ipcountry`, `cf-region-code`, `x-vercel-ip-country`, `x-vercel-ip-country-region`), live `state_mode_permissions` lookup. Issues a signed 24h `geo_verification_receipts` row and appends to `compliance_action_logs`; returns `{ allowed, state, detected_state, state_name, site_access, modes, message, reason, status_badge, receipt_id, expires_at }`. Raw coordinates, accuracy, timezone and headers are never persisted or logged; no external APIs or keys |
| `admin-state-compliance` | GET, PATCH, POST | Owner only. `GET` → `{ states, geolocation_logs, updated_at, updated_by }` including `site_access` + four mode switches. `PATCH`/`POST` `{ states: [...all 51 jurisdictions with site_access + 4 booleans...], reason }` → validates codes, booleans and complete 51-row coverage, updates changed rows, audits `state_compliance.update` with before/after grids + diff; live switches apply immediately through `assert_paid_action_allowed` |
| `admin-compliance-logs` | GET | Owner/Manager/HR (`audit.view`). Master `compliance_action_logs` feed: `filter=all\|geo\|deposits\|entries\|withdrawals\|blocked`, `q` (username, user ID, 2-letter state or receipt ID), `user_id`, `state`, `limit`, `format=csv`. Returns `{ logs, count, returned, filter }` newest first |
| `admin-tournaments` | GET, POST, PATCH | Manager/Owner; create (`POST`) a Win-and-Advance Single-Elimination bracket tournament only: optional `template_id` from `tournament_templates`, `bracket_mode` `1v1|2v2` (2v2 for Warzone/Fortnite/Battlefield 6 only), `format_card`, `bracket_size` max capacity 2–10,000, entry fee `$0–$500`, `prize_pool_mode: "dynamic" | "guaranteed"` with `guaranteed_prize_pool` $1–$1,000,000 required for guaranteed events (guaranteed forces `entry_fee = 0`; the platform funds the fixed pool), future `starts_at` date/time; `{ action: "launch" | "cancel" }`. Cancel policy: `scheduled` → **100% Mass Refund** (each entry split back to its original buckets via `refund_entry_split` + `clawback_tournament_rewards`, records `cancelled_before_start = true`, `cancellation_refund_pct = 100`); `live` → cancelled with **no refunds** (`cancellation_refund_pct = 0`); entrants who miss a tournament match are never refunded |
| `admin-withdrawals` | GET, PATCH | Manager/Owner; `{ id, action, reason }` → `review_withdrawal` |
| `admin-disputes` | GET, PATCH | Support/Manager/Owner; `{ id, action, reason }` → `resolve_dispute`; actions `award_a`, `award_b`, `void_refund`, `award_a_penalize_b`, `award_b_penalize_a`, `escalate` (penalize actions run the Owner-configured false-report strike ladder) |
| `admin-staff` | GET, POST, PATCH | HR/Owner; invite (Auth admin invite), role change, suspend/reactivate; Owner protected |
| `admin-kyc` | GET, PATCH | HR decision; Owner read-only |
| `admin-tickets` | GET, PATCH | `{ id, action: "resolve", note }` |
| `twitch-clips` | POST | Support/Manager/Owner; `POST /helix/clips`, stores URL in `anti_cheat_flags` |
| `sync-twitch-oauth-profile` | POST | Signed-in player with a linked Twitch Auth identity: Helix `GET /users?id=<provider_id>` → saves `twitch_user_id` (unique), `twitch_username`, `twitch_avatar_url`, `twitch_broadcaster_type`, `twitch_account_created_at`; blocks duplicate Twitch links |
| `verify-live-ready` | POST | Body `{ match_id }`: captain + verified Twitch link required; Helix `GET /streams?user_id=` must be live; saves `p1_/p2_stream_id`, `stream_started_at`, `game_name`, `stream_title`; when both players are live, creates both `stream.offline` EventSub webhook subscriptions FIRST, then sets `match_started_at`, `status='live'` and `p1_/p2_eventsub_id` (if monitoring cannot be enabled the match is not started, `502 EVENTSUB_SUBSCRIBE_FAILED`) |
| `twitch-eventsub-webhook` | POST | Public webhook (`verify_jwt=false`): HMAC check + 10-minute replay window, challenge echo, `stream.offline` during an active match → `p1_/p2_disconnected_at`, `dispute_status='flagged_disconnect'`, system note in `dispute_reason`, match held (`status='disputed'`, prize release frozen), staff dispute + anti-cheat flag, system chat note; the guarded match update is the idempotency anchor so Twitch retries finish partial failures; VOD generation runs after the 204 with background retries |
| `twitch-eventsub` | POST | Legacy alias for the same webhook handler |
| `generate-match-vods` | POST | Body `{ match_id }`; match participant or `disputes.view` staff; only when the match is ended or on hold (`409 MATCH_STILL_ACTIVE` while live): deletes active EventSub subscriptions, finds each player's archive VOD by `stream_id`, stores `vod_url`, start/end `?t=XhYmZs` timestamps (match start − 30s, match end or disconnect time), `vod_duration`, `has_muted_audio`; existing links are kept when the VOD is not published yet or Twitch errors |
| `gocardless-webhook` | POST | Webhook: signature check, idempotent settlement — full deposit credit moves pending ACH → available; the `ach_fee` row is informational because the fee is charged on top at checkout and never deducted from the wallet credit |

Example — Owner adds a game:

```bash
curl -X POST "$SUPABASE_URL/functions/v1/admin-games-config" \
  -H "Authorization: Bearer $USER_JWT" -H "apikey: $SUPABASE_ANON_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name":"Rocket League","slug":"rocket-league","platforms":["PC","PlayStation","Xbox","Crossplay"],
       "gamertag_label":"Epic Games","twitch_category_id":"30921","is_active":true,"reason":"Launch new title"}'
```

## Security notes

- `service_role` is used only server-side inside Edge Functions after `requireStaff()` passes.
- RPCs that depend on the caller identity (`review_withdrawal`, `resolve_dispute`, `review_kyc`,
  `resolve_support_ticket`) are called with a caller-scoped client (`userClient(req)`), never with
  the service role, so `auth.uid()` and `current_app_role()` resolve to the staff member.
- `staff_audit_logs` is append-only (trigger + revoked grants). RPCs and edge functions always pass
  a reason; audit rows store before/after JSON snapshots.
- Wallet/ledger mutations only happen in `SECURITY DEFINER` functions; clients have no direct
  INSERT/UPDATE/DELETE grants on `wallets`, `ledger_transactions`, `withdrawals`, `matches`,
  `tournament_registrations`, `staff_audit_logs`, the config tables
  (`platform_settings`, `games_config`, `h2h_formats`, `tournament_templates`) or `tournaments`.
- Dispute settlement (`resolve_dispute`) resolves parties from the match when the dispute row
  leaves them empty, requires the match to still be `disputed`, keys prize payment/refund/fee ledger
  rows by match id (with a partial unique index for one live dispute per match), and keeps
  anti-cheat flags open when a case is escalated.
- Tournament cancellation in `admin-tournaments` issues a 100% Mass Refund only when the event is still `scheduled` (before start): it calls `refund_entry_split` per registered player so the Play Credits portion returns to Play Credits and the cash portion returns to Available Cash, then `clawback_tournament_rewards` to reverse that entry's VIP cashback and affiliate commission. Cancelling a `live` event marks it cancelled with no refunds; entrants who miss a tournament match are not refunded.
- `resolve_dispute`'s penalize actions call `apply_false_report_strike` with the `dispute:<id>` reference, so replaying the same dispute can never double-charge the fine.
- Chat moderation (`chat.moderate`) covers Support, Manager and Owner only. Public chat reads hide messages from banned authors; private match chats are readable only by the competing players and chat-moderate staff. `match_chat_messages` is append-only from clients (no update/delete grants). Public chat text is filtered in both the UI (`validatePublicChatText`) and the database (`validate_public_chat_body`); never rely on client-side filtering alone.
- Affiliate commissions are automatic and vest only when the referred friend finishes and the score is final: H2H commissions are credited inside `settle_h2h_match`, and tournament commissions are credited by the `tournaments_affiliate_on_complete` trigger / `settle_tournament_affiliate_commissions` when a paid tournament reaches `status = 'completed'` (not at registration). Free-entry events never earn commission; cancelling a tournament before completion never creates commission for it. Active VIP Pass subscribers unlock instantly on subscribe (`20261222000003`); cancelling returns them to the Standard gate using saved milestone progress. Any out-of-repo bracket finalizer must move the tournament to `status = 'completed'` (the trigger pays automatically); call `settle_tournament_affiliate_commissions(id)` directly only if settlement happens outside that status update. Referral sign-ups are attached with `claim_referral` — call it from the signup flow with the requesting IP and a device hash so same-IP/duplicate-device friends are flagged before any commission can vest.
- VIP subscription, cashback and affiliate RPCs are granted to `authenticated` only for player-facing actions (`subscribe_vip`, `cancel_vip`, `lock_h2h_entry`, `register_for_tournament`, `request_withdrawal`). Cashback/commission/settlement/refund helpers are `service_role` only; reconciliation RPCs (`settle_h2h_match`, `refund_entry_split`) must be called from trusted backend code after a verified match result.
- `admin-monetization` is restricted to `staff.role = 'owner'` in addition to the `settings.edit` permission check; clients have SELECT-only access to `monetization_settings` and no write grants on `vip_memberships`, `affiliate_accounts`, `referrals` or `affiliate_commissions`.
- `admin-match-rules` is Owner-only for rule reads and saves (and requires `settings.edit`); strike/expiry actions are Manager/Owner only. The RPCs `apply_false_report_strike` and `expire_unplayed_match` (0012) are revoked from `public/anon/authenticated` and granted to `service_role` only; `cancel_h2h_mutual` is granted to `authenticated` and resolves the caller from `auth.uid()`. Clients have SELECT-only access to `match_rules_settings` (public), `strikes` (own rows or `disputes.resolve`) and `ban_blacklist` (`enforcement.manage`), with no write grants. H2H matches with no score at 00:00:00 expire with a 100% refund ($0 fee, no SR penalty); tournament cancellation before start refunds 100% (after start: no refunds).
- **100% in-house state eligibility & compliance audit (20261223000005):** `geo-check` requires no
  external API keys. It embeds a simplified US Census state polygon dataset, runs a bounding-box +
  ray-casting point-in-polygon lookup in memory, cross-checks the browser IANA timezone against the
  detected state and cross-checks optional hosting headers (`cf-ipcountry`, `cf-region-code`,
  `x-vercel-ip-country`, `x-vercel-ip-country-region`), failing closed on non-US countries, timezone
  spoofing and conflicting non-neighbour regions. Raw GPS coordinates, accuracy, timezone and headers
  exist only in volatile Edge Function memory and are never persisted or logged.
- `geo_verification_receipts` stores only a signed, non-PII 24-hour receipt (`detected_state`,
  `site_access`, `allowed_modes`, `check_method = in_house_gps_tz_header`, `consent_version = v1.0`,
  timestamps). HMAC signing keys live in the private `geo_receipt_signing_keys` table and are only used
  through SECURITY DEFINER functions.
- `compliance_action_logs` is the append-only master audit trail (`GEO_CONSENT_CHECK`,
  `DEPOSIT_APPROVED`, `PAID_H2H_ENTRY_APPROVED`, `TOURNAMENT_ENTRY_APPROVED`, `WITHDRAWAL_APPROVED`,
  `ACTION_BLOCKED_GEO`). Clients have SELECT only and RLS limits reads to staff with `audit.view`;
  the update/delete trigger blocks tampering. Staff read it through `admin-compliance-logs`
  (filters, search and CSV export).
- `assert_paid_action_allowed(user, kind, pool_mode, reference_id, amount_cents)` always checks a
  signed non-expired receipt, always re-reads the live `state_mode_permissions` row (switches flipped
  in Staff Console → State Permissions apply immediately even with an active receipt), enforces
  `site_access` plus the four mode switches, and appends the matching approval row to
  `compliance_action_logs`. `request_withdrawal` calls the same gate and logs `WITHDRAWAL_APPROVED`.
- The legacy `geolocation_logs` table and the five-state sandbox blocklist remain for historical
  reporting only. This is not legal advice — validate state rules with counsel before launch.
- A player-facing KYC upload flow is an integration point left for your storage provider.
- The stub functions intentionally omit rate limiting, CAPTCHA/step-up auth on high-value withdrawals
  and email delivery templates — add those before production traffic.
