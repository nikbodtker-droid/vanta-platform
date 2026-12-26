# Terminology audit — before/after change log

Audit date: 2026-12-24. Scope: the whole VANTA Skill Arena codebase (frontend UI text, button labels, tooltips, error messages, notifications, seed content, legal/rules pages, admin console, edge functions, database migrations, AI Referee service, tests, docs).

## What was changed

- All user-facing text, labels, tooltips, toasts, errors, notifications, chat seeds, comments, docs, admin copy and payment/audit narration now use skill-competition wording: **match / tournament / contest**, **entry fee**, **prize pool / prize / cash prize**, **platform fee**, **player / competitor**, **account balance / available cash**, **withdrawal**.
- `MyPark / Ante-Up` and `Park, MyCourt, or Ante-Up` (NBA 2K catalog entries) now read `MyPark / MyCourt` and `Park, MyCourt, or Pro-Am`. The generated files `supabase/migrations/20261223000001_master_game_catalog.sql` and the catalog section of `supabase/seed.sql` were rebuilt with `npm run gen:catalog`.
- `format_name` trigger/function defaults changed from `1v1 Wager` / `2v2 Wager` to `1v1 Match` / `2v2 Match`; the UI also normalizes legacy stored labels (`… Wager` → `… Match`) for display only.
- Legal/tax display labels: `Net Winnings (1099-MISC)` → `Net Prizes (1099-MISC)`, `Total Cash Payouts` → `Total Cash Prizes`, `Payout API fee` → `Withdrawal API fee`, admin `Payouts` tab label → `Withdrawals`.
- `good luck` → `good games`; `YOUR BANKROLL.` → `YOUR ACCOUNT BALANCE.`; `RNG seed` → `simulation seed`; `house odds` sentence rewritten; `split-staking` → `splitting entry fees`.
- Rows saved before this update keep their ids, keys and balances. Legacy wording in saved demo records (localStorage) is rewritten on load by `normalizeLegacyDatabaseCopy()` in `src/lib/terminology.ts`; legacy wording in database rows is rewritten by the backfill migration `supabase/migrations/20261224000003_terminology_backfill.sql`.

## What was intentionally NOT renamed (code contract)

These keep their old names because code, database schemas, permissions or external endpoints depend on them. None of them is shown as prose in the UI.

- **Database:** tables, columns and functions such as `pot`, `payouts`, `payout_split`, `payout_api_fee`, `tax_year_net_winnings()`, `high_dollar_payout_threshold`, `format_name`, `prize_payout` type, `withdrawal_payout` type, `h2h-payout:` / `dispute-payout:` / `withdrawal-payout:` reference prefixes, `payout_handles`, and permission slugs `payouts.review` / `payouts.high_value`. Ledger type value `winnings` is unchanged.
- **Edge functions / API:** function folder slugs, RPC names, request/response keys, audit action types (`payout.approve`, `payout.escalate`, `payout.reject`, `payout.mark_paid`).
- **AI Referee HTTP API:** routes `POST /start-wager`, `GET /wager/{match_id}`, `POST /wager/{match_id}/submit-scores`, `POST /wager/{match_id}/lock-dispute`, payload keys `wager`, `wager_config`, `wager_type`, event `wager.ai_completed`, error code `WAGER_NOT_FOUND`, env vars `WAGER_*` / `MAX_WAGER_DURATION_SECONDS`. Only their descriptions, comments, log text and user strings changed.
- **Frontend:** variables, props, types, object keys, enum/state values and lookup keys (`match.pot`, `totalPot`, `netPayout`, `payoutSplit`, `teammatePayout`, `wager`, `wagerRule`, `tx.type === 'winnings'`, tab id `'payouts'`, filter id `'winnings'`, log kind `'payout'`, `LFG_WAGER_OPTIONS` values, `SandboxLogKind`), route paths, URL params, CSS classes/ids, DOM ids (`lfg-wager`, `challenge-wager`, `duo-invite-payout-terms`, …), localStorage keys, env var names and file names.
- **Vite dev proxy** key `'/wager'` and the AI Referee `/wager/{match_id}` URL used by the `/watch` feed (runtime API path).

## Checks after the changes

- `npm run gen:catalog` + `npm run check:catalog`: catalog in sync (39 games, 110 formats, 28 templates, 28 gamertag labels).
- `npm run build`: exit 0.
- `npm test`: 56 tests, 56 pass, 0 fail.
- `python3 -m py_compile ai-referee/*.py ai-referee/tests/*.py`: exit 0.
- `normalizeLegacyDatabaseCopy()` run over the pre-change seed database: 39 text values rewritten, 0 identifier/enum values changed, 0 gambling terms left, idempotent on a second pass.
- `rg` scan over `src`, `supabase`, `docs`, `scripts`, `tests`, `ai-referee`, `index.html`, `vite.config.ts`: remaining matches are only the identifiers/keys/API names listed above. `.env` / `.env.local` were not touched. `index.html` had no gambling wording and is unchanged.
- The backfill migration was written against the existing schema definitions but not run against a live Postgres database (no local database in this workspace).

## Files modified (128) and new files (2)

- **Frontend — Pages (`src/pages/`):** 11 files
- **Frontend — Components (`src/components/`):** 22 files
- **Frontend — Admin (`src/admin/`):** 17 files
- **Frontend — Library, Data, Context, Types (`src/lib/`, `src/data/`, `src/context/`, `src/types.ts`):** 25 files
- **Frontend — Styles (comments only, `src/styles/`):** 5 files
- **Backend — Edge Functions (`supabase/functions/`):** 8 files
- **Backend — Database migrations, seed & guide (`supabase/migrations/`, `supabase/seed.sql`, `supabase/README.md`):** 22 files
- **AI Referee (`ai-referee/`):** 11 files
- **Tests, scripts, docs & config:** 7 files
- **New files:** `src/lib/terminology.ts`, `supabase/migrations/20261224000003_terminology_backfill.sql`
- **This report:** `docs/terminology-audit.md`

How to read each entry: the full original line (`before`) → the full new line (`after`). `(×N)` means the same line change appears N times in that file. `*(removed)*` marks a deleted line with no matching new line; `*(added)*` marks a new line with no matching old line. Very long lines are shortened in the middle with `…`.

---

## Frontend — Pages (`src/pages/`)

### src/pages/AdminPage.tsx

- `{ id: 'payouts', label: 'Payouts', icon: Wallet, visible: (role) => can(role, 'payouts.review') },` → `{ id: 'payouts', label: 'Withdrawals', icon: Wallet, visible: (role) => can(role, 'payouts.review') },`
- `dispute submissions. Treasury metrics, the payout queue, disputes, KYC records, platform settings and` → `dispute submissions. Treasury metrics, the withdrawal queue, disputes, KYC records, platform settings and`

### src/pages/ChatPage.tsx

- `` gameName: `${gameName(match.game)} · 1v1 Wager`, `` → `` gameName: `${gameName(match.game)} · 1v1 Match`, ``
- `<span>Wager / Entry</span>` → `<span>Entry Fee</span>` (×2)
- `<label htmlFor="lfg-wager">Wager Amount / Entry</label>` → `<label htmlFor="lfg-wager">Entry Fee</label>`
- `<Shield size={13} /> Public cards cannot contain external links or payment handles. Wager entries are` → `<Shield size={13} /> Public cards cannot contain external links or payment handles. Entry fees are`
- `: 'Live lobby chat — use the feed or Online Wagers to challenge players.'}` → `: 'Live lobby chat — use the feed or Online Matches to challenge players.'}`
- `<label htmlFor="challenge-wager">Wager / Entry</label>` → `<label htmlFor="challenge-wager">Entry Fee</label>`

### src/pages/HeadToHeadPage.tsx

- `// 2v2 team challenge: pot is the Total Match Pot stored on the challenge; 1v1 keeps existing pot math.` → `// 2v2 team challenge: the prize pool is the Total Prize Pool stored on the challenge; 1v1 keeps the existing prize-pool math.`
- `<span>TOTAL MATCH POT</span>` → `<span>TOTAL PRIZE POOL</span>`
- `NET TEAM WINNINGS · AFTER {pctLabel(settings.h2hFeePct)} FEE · 50/50 SPLIT` → `NET TEAM PRIZE · AFTER {pctLabel(settings.h2hFeePct)} FEE · 50/50 SPLIT`
- `<span>NET PAYOUT · AFTER {pctLabel(settings.h2hFeePct)} FEE</span>` → `<span>NET PRIZE · AFTER {pctLabel(settings.h2hFeePct)} FEE</span>`
- `// /watch "Challenge / Start Wager" deep link: /play?game=warzone&mode=challenge` → `// /watch "Challenge / Start Match" deep link: /play?game=warzone&mode=challenge`
- `// In "All games" the stake filter offers every tier used by active formats.` → `// In "All games" the entry-fee filter offers every tier used by active formats.`
- `<span className="grad-emerald">CASH OUT.</span>` → `<span className="grad-emerald">CLAIM PRIZES.</span>`
- `Pick a game, set your stake, get matched by skill. Winner takes the pot minus a` → `Pick a game, set your entry fee, get matched by skill. Winner takes the prize pool minus a`
- `<span className="h2h-mini-label">STAKE</span>` → `<span className="h2h-mini-label">ENTRY FEE</span>`
- `All payouts shown after the {pctLabel(settings.h2hFeePct)} platform software fee.` → `All prizes shown after the {pctLabel(settings.h2hFeePct)} platform software fee.`
- `<span>Both stakes are held until the match is confirmed.</span>` → `<span>Both entry fees are held until the match is confirmed.</span>`
- `<span>No hidden cuts. Net payout is shown before you accept.</span>` → `<span>No hidden cuts. Net prize is shown before you accept.</span>`
- `<span>NET WINNER PAYOUT</span>` → `<span>NET WINNER PRIZE</span>`

### src/pages/LegalPage.tsx

- `Before you enter paid skill-based competitions, deposit funds, or request a payout, we must` → `Before you enter paid skill-based competitions, deposit funds, or request a withdrawal, we must`

### src/pages/MatchRoomPage.tsx

- `return 'Match settled. Winnings and fees are posted to your wallet ledger.';` → `return 'Match settled. Prizes and fees are posted to your wallet ledger.';`
- `` ? `locked · ${team.teammateSharePct}% winnings share` `` → `` ? `locked · ${team.teammateSharePct}% prize share` ``
- `<span>{isTeam ? 'TOTAL MATCH POT' : 'ENTRY LOCKED'}</span>` → `<span>{isTeam ? 'TOTAL PRIZE POOL' : 'ENTRY LOCKED'}</span>`
- `<span>{isTeam ? 'NET TEAM WINNINGS' : 'NET WINNER PAYOUT'}</span>` → `<span>{isTeam ? 'NET TEAM PRIZE' : 'NET WINNER PRIZE'}</span>`
- `<strong>{money(team.totalPot)}</strong> Total Match Pot. If {team.teammateUsername}{' '}` → `<strong>{money(team.totalPot)}</strong> Total Prize Pool. If {team.teammateUsername}{' '}`
- `<dt>Teammate payout if win</dt>` → `<dt>Teammate prize if win</dt>`
- `<span className="tm-pending-label">ESCROW &amp; PAYOUT SPLIT</span>` → `<span className="tm-pending-label">ESCROW &amp; PRIZE SPLIT</span>`
- `<dt>Total Match Pot</dt>` → `<dt>Total Prize Pool</dt>`
- `<dt>Net Team Winnings after fee</dt>` → `<dt>Net Team Prize after fee</dt>`
- `` {isTeam && team ? `Captain share (${team.captainSharePct}%)` : 'net payout'}{' '} `` → `` {isTeam && team ? `Captain share (${team.captainSharePct}%)` : 'net prize'}{' '} ``
- `({money(match.pot)} {isTeam ? 'Total Match Pot' : 'pot'} − {money(match.fee)} platform fee` → `({money(match.pot)} {isTeam ? 'Total Prize Pool' : 'prize pool'} − {money(match.fee)} platform fee`
- `` ? ` = ${money(match.netPayout)} Net Team Winnings · teammate ${team.teammateUsername} ${team.teammateSharePct}% = ${money(team.teammatePayout)}` `` → `` ? ` = ${money(match.netPayout)} Net Team Prize · teammate ${team.teammateUsername} ${team.teammateSharePct}% = ${money(team.teammatePayout)}` ``
- `` : `You outplayed ${opponentName}. The net payout is already in your Available Cash — withdrawable via PayPal or Venmo.` `` → `` : `You outplayed ${opponentName}. The net prize is already in your Available Cash — withdrawable via PayPal or Venmo.` ``
- `<span>Total pot</span>` → `<span>Total prize pool</span>` (×3)
- `<span>Net Team Winnings</span>` → `<span>Net Team Prize</span>` (×2)
- `<span>Net payout credited to Available Cash</span>` → `<span>Net prize credited to Available Cash</span>`
- `<span>Total Match Pot</span>` → `<span>Total Prize Pool</span>`
- `<span>Net winner payout</span>` → `<span>Net winner prize</span>` (×2)
- `<p>Payouts are on hold until the Fair Play team makes a final decision.</p>` → `<p>Prize payments are on hold until the Fair Play team makes a final decision.</p>`
- `<strong>Decision &amp; payout</strong>` → `<strong>Decision &amp; prize</strong>`
- `<span>{isTeam ? 'NET TEAM WINNINGS' : 'POTENTIAL NET PAYOUT'}</span>` → `<span>{isTeam ? 'NET TEAM PRIZE' : 'POTENTIAL NET PRIZE'}</span>`
- `<h3>Payout breakdown</h3>` → `<h3>Prize breakdown</h3>`
- `<span>Total Match Pot (selected wager)</span>` → `<span>Total Prize Pool (selected entry fee)</span>`
- `Total Match Pot minus the flat {h2hPctLabel} fee = Net Team Winnings,{' '}` → `Total Prize Pool minus the flat {h2hPctLabel} fee = Net Team Prize,{' '}`
- `Winner receives the pot minus the flat {h2hPctLabel} fee. The losing entry stays in the pot.` → `Winner receives the prize pool minus the flat {h2hPctLabel} fee. The losing entry stays in the prize pool.`

### src/pages/MyMatchesPage.tsx

- `` : `Teammate locked · Total Pot ${money(team.totalPot)}`} `` → `` : `Teammate locked · Total Prize Pool ${money(team.totalPot)}`} ``
- `<span>TOTAL MATCH POT</span>` → `<span>TOTAL PRIZE POOL</span>`
- `<span>{isWin ? 'PAID TO YOU' : 'NET PAYOUT'}</span>` → `<span>{isWin ? 'PAID TO YOU' : 'NET PRIZE'}</span>`
- `Confirm scores, jump into live rooms, and track every payout. Matches must be played and a` → `Confirm scores, jump into live rooms, and track every prize. Matches must be played and a`
- `<span>H2H NET PAYOUTS · DEMO HISTORY</span>` → `<span>H2H NET PRIZES · DEMO HISTORY</span>`

### src/pages/ReferPage.tsx

- `H2H pot and <strong>paid</strong> tournament entry your referred friends compete in — paid out of` → `H2H prize pool and <strong>paid</strong> tournament entry your referred friends compete in — paid out of`
- `<span className="refer-tier-label">COMMISSION PAYOUT BUCKET</span>` → `<span className="refer-tier-label">COMMISSION REWARD BUCKET</span>`
- `<span className="refer-earn-split-title">ALL-TIME BY PAYOUT BUCKET</span>` → `<span className="refer-earn-split-title">ALL-TIME BY REWARD BUCKET</span>`
- `<strong>{pctLabel(plan.affiliateCommissionPct)} of paid H2H pots</strong> —{' '}` → `<strong>{pctLabel(plan.affiliateCommissionPct)} of paid H2H prize pools</strong> —{' '}`
- `<span className="eyebrow">TWO-TIER PAYOUT RULES</span>` → `<span className="eyebrow">TWO-TIER COMMISSION RULES</span>`
- `<Swords size={13} /> {pctLabel(plan.affiliateCommissionPct)} of paid H2H pots` → `<Swords size={13} /> {pctLabel(plan.affiliateCommissionPct)} of paid H2H prize pools`
- `<p>Every credited payout and blocked attempt, newest first.</p>` → `<p>Every credited commission and blocked attempt, newest first.</p>`
- `{pctLabel(plan.affiliateCommissionPct)} of the paid H2H pot and {pctLabel(plan.affiliateCommissionPct)} of` → `{pctLabel(plan.affiliateCommissionPct)} of the paid H2H prize pool and {pctLabel(plan.affiliateCommissionPct)} of`
- `list are counted. Your current payout bucket:{' '}` → `list are counted. Your current reward bucket:{' '}`

### src/pages/RulesPage.tsx

- `{ id: 'fees', num: '03', label: 'Fees, deposits & payouts', icon: Percent },` → `{ id: 'fees', num: '03', label: 'Fees, deposits & withdrawals', icon: Percent },`
- `q: 'How is the winner payout calculated?',` → `q: 'How is the winner prize calculated?',`
- `a: 'For Head-to-Head matches, both players pay the same entry fee. Total pot = entry × 2. VANTA keeps a flat 10% platform software fee, and the winner receives the remaining 90%. Example: $25 entry × 2 = $50 pot, minus $5 fee = $45.00 net payout. Eve … gs always land in Available Cash, and active VIPs earn 2% cashback on their own entry fee (capped at the 10% H2H cut).',` → `a: 'For Head-to-Head matches, both players pay the same entry fee. Total prize pool = entry × 2. VANTA keeps a flat 10% platform software fee, and the winner receives the remaining 90%. Example: $25 entry × 2 = $50 prize pool, minus $5 fee = $45.00 n … es always land in Available Cash, and active VIPs earn 2% cashback on their own entry fee (capped at the 10% H2H cut).',`
- `a: 'You can withdraw to PayPal by email or Venmo by @username or U.S. phone number. The legal name on the PayPal or Venmo account must match your VANTA profile. Every month includes 1 free standard withdrawal ($0.00 fee). Each additional standard wit …  (or the Owner-configured VIP allowance). Play Credits are never withdrawable — only Available Cash can be cashed out.',` → `a: 'You can withdraw to PayPal by email or Venmo by @username or U.S. phone number. The legal name on the PayPal or Venmo account must match your VANTA profile. Every month includes 1 free standard withdrawal ($0.00 fee). Each additional standard wit … h (or the Owner-configured VIP allowance). Play Credits are never withdrawable — only Available Cash can be withdrawn.',`
- `a: 'If a reported score is wrong, open a dispute within the 10-minute evidence window. You can drag and drop video or screenshot files, or paste a Twitch VOD / unlisted YouTube link with a required timestamp. After you submit, the match status become … am reviews both players’ evidence within 24 hours. Decisions are final. False disputes can lower your Fair-Play score.',` → `a: 'If a reported score is wrong, open a dispute within the 10-minute evidence window. You can drag and drop video or screenshot files, or paste a Twitch VOD / unlisted YouTube link with a required timestamp. After you submit, the match status become … am reviews both players’ evidence within 24 hours. Decisions are final. False disputes can lower your Fair-Play score.',`
- `a: 'VANTA uses per-state access permissions that the Owner can change at any time in Platform Settings → State Permissions. The 14 restricted states are switched OFF by default and the entire website is blocked there behind a full-screen Region Restr … te, including registration, lobbies, deposits and free or paid events. You must be 18 or older to enter paid contests.',` → `a: 'VANTA uses per-state access permissions that the Owner can change at any time in Platform Settings → State Permissions. The 14 restricted states are switched OFF by default and the entire website is blocked there behind a full-screen Region Restr … te, including registration, lobbies, deposits and free or paid events. You must be 18 or older to enter paid contests.',`
- `` .replace('minus $5 fee = $45.00 net payout', `minus ${money(exampleFee)} fee = ${money(exampleNet)} net payout`) `` → `` .replace('minus $5 fee = $45.00 net prize', `minus ${money(exampleFee)} fee = ${money(exampleNet)} net prize`) ``
- `` a: `${instantConfirmRule} Conflicting scores immediately open the ${db.rules.disputeEvidenceMins}-minute Dispute Evidence Modal displaying the ${db.rules.strikeTiers.length}-strike false-report penalty warning. In H2H, the winner's net payout lands i … ashbackLabel} VIP Play Credits are credited. In bracket tournaments, the winner advances to the next slot immediately.`, `` → `` a: `${instantConfirmRule} Conflicting scores immediately open the ${db.rules.disputeEvidenceMins}-minute Dispute Evidence Modal displaying the ${db.rules.strikeTiers.length}-strike false-report penalty warning. In H2H, the winner's net prize lands in … ashbackLabel} VIP Play Credits are credited. In bracket tournaments, the winner advances to the next slot immediately.`, ``
- `matchmaking, scoring, disputes, and payouts work before you lock an entry.` → `matchmaking, scoring, disputes, and prize payments work before you lock an entry.`
- `Real stakes require real trust. Report honestly, record your matches, and keep` → `Real competition requires real trust. Report honestly, record your matches, and keep`
- `<span>Government-issued ID may be requested during payout review.</span>` → `<span>Government-issued ID may be requested during withdrawal review.</span>`
- `<span>Outcomes depend on player performance, not chance or house odds.</span>` → `<span>Outcomes depend on player skill and performance.</span>`
- `<span className="eyebrow">FEES, DEPOSITS &amp; PAYOUTS</span>` → `<span className="eyebrow">FEES, DEPOSITS &amp; WITHDRAWALS</span>`
- `Both H2H players pay the same entry. The pot is <strong>entry × 2</strong>.` → `Both H2H players pay the same entry. The prize pool is <strong>entry × 2</strong>.`
- `VANTA keeps a flat {h2hPctLabel} of the pot; the winner receives {h2hKeepLabel}.` → `VANTA keeps a flat {h2hPctLabel} of the prize pool; the winner receives {h2hKeepLabel}.`
- `<strong>{money(examplePot)} pot</strong>` → `<strong>{money(examplePot)} prize pool</strong>`
- `<span className="total">Net winner payout</span>` → `<span className="total">Net winner prize</span>`
- `<h3>PayPal &amp; Venmo payouts</h3>` → `<h3>PayPal &amp; Venmo withdrawals</h3>`
- `legal name. Requests sit in Pending Review until an admin approves payout.` → `legal name. Requests sit in Pending Review until an admin approves the withdrawal.`
- `payout.` → `the prize is paid.`
- `Winnings post to Available Balance with a separate ledger line for match` → `Prizes post to Available Balance with a separate ledger line for the match`
- `winnings and the {h2hPctLabel} platform software fee. Withdraw to PayPal or Venmo` → `prize and the {h2hPctLabel} platform software fee. Withdraw to PayPal or Venmo`
- `<li>The match moves to Disputed status and payouts are placed on hold.</li>` → `<li>The match moves to Disputed status and prizes are placed on hold.</li>`
- `<span>Collusion, split-staking, or intentionally losing to transfer funds</span>` → `<span>Collusion, splitting entry fees to transfer funds, or intentionally losing to transfer funds</span>`
- `involve withholding payouts pending review.` → `involve withholding prize payments pending review.`
- `VANTA sandbox demo. No real money, real bank debits, or real payouts occur. All` → `VANTA sandbox demo. No real money, real bank debits, or real withdrawals occur. All`

### src/pages/TournamentDetailPage.tsx

- `<span className="eyebrow">PAYOUT TABLE</span>` → `<span className="eyebrow">PRIZE TABLE</span>`
- `` : `Pool = entrants × entry fee × (1 − ${pctLabel(settings.tournamentFeePct)}). It grows with every registration. Changing the Tournament Platform Fee in Platform Settings recalculates this pool and the payouts.`} `` → `` : `Pool = entrants × entry fee × (1 − ${pctLabel(settings.tournamentFeePct)}). It grows with every registration. Changing the Tournament Platform Fee in Platform Settings recalculates this prize pool and the prizes.`} ``
- `` : ` · teammate ${duoInviteSharePct(invite)}% payout share (acceptance required)`}{' '} `` → `` : ` · teammate ${duoInviteSharePct(invite)}% prize share (acceptance required)`}{' '} ``

### src/pages/WalletPage.tsx

- `{ id: 'winnings', label: 'Match Winnings' },` → `{ id: 'winnings', label: 'Match Prizes' },`
- `// Staff payout queues for other players live in the same table; the wallet shows only yours.` → `// Staff withdrawal queues for other players live in the same table; the wallet shows only yours.`
- `YOUR BANKROLL<span className="grad-emerald">.</span>` → `YOUR ACCOUNT BALANCE<span className="grad-emerald">.</span>`
- `entered with Play Credits and the prize payout lands in Available Cash.` → `entered with Play Credits and the prize lands in Available Cash.`
- `Withdrawable cash — cleared deposits, match winnings and VIP affiliate payouts. Only` → `Withdrawable cash — cleared deposits, match prizes and VIP affiliate commissions. Only`
- `<span>NET WINNINGS · DEMO HISTORY</span>` → `<span>NET PRIZES · DEMO HISTORY</span>`
- `<em>Match and tournament winnings after fees</em>` → `<em>Match and tournament prizes after fees</em>`
- `` : `Standard payouts take 1–5 business days · ${money(extraWithdrawalFee)} each additional`} `` → `` : `Standard withdrawals take 1–5 business days · ${money(extraWithdrawalFee)} each additional`} ``
- `payout, and withdrawal appears here the moment it happens. Use Pending to track` → `prize, and withdrawal appears here the moment it happens. Use Pending to track`

### src/pages/WatchLivePage.tsx

- `* recently finished wagers. Only the card in view mounts Twitch players and polls` → `* recently finished matches. Only the card in view mounts Twitch players and polls`
- `// Real Supabase wagers (live + recently completed) lead the feed; demo cards stay as fallback.` → `// Real Supabase matches (live + recently completed) lead the feed; demo cards stay as fallback.`
- `// "Challenge / Start Wager": open H2H Match Setup in Challenge mode, preselecting the` → `// "Challenge / Start Match": open H2H Match Setup in Challenge mode, preselecting the`
- `<h1 className="sr-only">Watch Live — ongoing and recently finished wagers</h1>` → `<h1 className="sr-only">Watch Live — ongoing and recently finished matches</h1>`

---

## Frontend — Components (`src/components/`)

### src/components/AuthModal.tsx

- `? 'Your player profile and a $0 wallet are created automatically. Wagers lock real wallet funds on the server.'` → `? 'Your player profile and a $0 wallet are created automatically. Matches lock real wallet funds on the server.'`
- `: 'Sign in to see your live wallet, create wagers, join open matches, and chat in match rooms.'}` → `: 'Sign in to see your live wallet, create matches, join open matches, and chat in match rooms.'}`

### src/components/BackendMatchRoomPage.tsx

- *(added)* → `import { formatNameLabel } from '../lib/terminology';`
- *(added)* → `/** Display label for backend format names; normalizes a legacy first word to "Match". */`
- `` * Live match room for real Supabase wagers (`/live-match/:id`). The public `` → `` * Live match room for real Supabase matches (`/live-match/:id`). The public ``
- `* cancel) goes through a SECURITY DEFINER RPC that handles the escrow and payouts.` → `* cancel) goes through a SECURITY DEFINER RPC that handles the escrow and prizes.`
- `setActionError('Enter a teammate username for this 2v2 wager.');` → `setActionError('Enter a teammate username for this 2v2 match.');`
- `'You joined the wager. Your stake is locked in escrow.',` → `'You joined the match. Your entry fee is locked in escrow.',`
- `runAction('confirm', () => confirmMatchScore(id), 'Final score confirmed. Payouts settled.');` → `runAction('confirm', () => confirmMatchScore(id), 'Final score confirmed. Prizes settled.');`
- `runAction('cancel', () => cancelH2hMatch(id), 'Wager cancelled. Your stake was refunded.');` → `runAction('cancel', () => cancelH2hMatch(id), 'Match cancelled. Your entry fee was refunded.');`
- `<h2>Online wagers are unavailable</h2>` → `<h2>Online matches are unavailable</h2>`
- `Browse online wagers` → `Browse online matches`
- `<Radio size={12} /> LIVE SUPABASE WAGER` → `<Radio size={12} /> LIVE SUPABASE MATCH`
- `{formatLabel(match.format)} · {match.format_name || 'Standard'} ·{' '}` → `{formatLabel(match.format)} · {formatNameLabel(match.format_name)} ·{' '}`
- `Pot <strong>{money(match.prize_pool)}</strong>` → `Prize pool <strong>{money(match.prize_pool)}</strong>`
- `Winner keeps pot − {match.platform_fee_pct}% fee · <strong>{money(winnerPayout)}</strong>` → `Winner keeps prize pool − {match.platform_fee_pct}% fee · <strong>{money(winnerPayout)}</strong>`
- `Scores and payouts are frozen until support reviews the Twitch VOD evidence.` → `Scores and prize payments are frozen until support reviews the Twitch VOD evidence.`
- `<Trophy size={14} /> Winner: @{match.winner_username} — payout settled` → `<Trophy size={14} /> Winner: @{match.winner_username} — prize paid`
- `Sign in or create an account to join this wager. Your profile and $0 wallet are created` → `Sign in or create an account to join this match. Your profile and $0 wallet are created`
- `This is your open wager. Cancel it before anyone joins for a full refund of your` → `This is your open match. Cancel it before anyone joins for a full refund of your`
- `locked stake.` → `locked entry fee.`
- `{busy === 'cancel' ? 'Cancelling…' : 'Cancel wager & refund'}` → `{busy === 'cancel' ? 'Cancelling…' : 'Cancel match & refund'}`
- `<Swords size={15} /> Join this wager` → `<Swords size={15} /> Join this match`
- `Joining locks {money(myStake)} from your play credits in escrow. The pot is{' '}` → `Joining locks {money(myStake)} from your play credits in escrow. The prize pool is{' '}`
- `` {busy === 'join' ? 'Locking stake…' : `Join wager · ${money(match.entry_fee)}`} `` → `` {busy === 'join' ? 'Locking entry fee…' : `Join match · ${money(match.entry_fee)}`} ``
- `Your opponent confirms before the pot settles.` → `Your opponent confirms before the prize is paid.`
- `settles the pot: the winner receives {money(winnerPayout)} after the{' '}` → `settles the prize: the winner receives {money(winnerPayout)} after the{' '}`
- `and settle the pot.` → `and settle the prize.`
- `{match.winner_id === userId ? 'You won this wager! ' : ''}` → `{match.winner_id === userId ? 'You won this match! ' : ''}`
- `` {match.winner_username ? `@${match.winner_username}` : 'declared'}. Payouts `` → `` {match.winner_username ? `@${match.winner_username}` : 'declared'}. Prizes ``
- `Only the players in this wager can act on it. Scores update live for spectators.` → `Only the players in this match can act on it. Scores update live for spectators.`

### src/components/BackendTournamentEntries.tsx

- `` return `Spot${entry.spot_number ? ` #${entry.spot_number}` : ''} locked. Good luck!`; `` → `` return `Spot${entry.spot_number ? ` #${entry.spot_number}` : ''} locked. Good games!`; ``
- `` return `Team spot${saved.spot_number ? ` #${saved.spot_number}` : ''} locked with @${saved.captain_username ?? 'captain'}. Good luck!`; `` → `` return `Team spot${saved.spot_number ? ` #${saved.spot_number}` : ''} locked with @${saved.captain_username ?? 'captain'}. Good games!`; ``

### src/components/DisputeModal.tsx

- `players&apos; evidence and VODs within 24 hours. Payouts are held until a decision is` → `players&apos; evidence and VODs within 24 hours. Prize payments are held until a decision is`
- `evidence and VODs within 24 hours. Payouts stay on hold until a decision is made.` → `evidence and VODs within 24 hours. Prize payments stay on hold until a decision is made.`

### src/components/EntryConfirmModal.tsx

- `Credits and cash returns to Available Cash. Winnings from a win are paid to Available Cash.` → `Credits and cash returns to Available Cash. Prizes from a win are paid to Available Cash.`

### src/components/EntryPaymentNote.tsx

- `free withdrawal{db.settings.freeMonthlyWithdrawals === 1 ? '' : 's'} per month. Winnings` → `free withdrawal{db.settings.freeMonthlyWithdrawals === 1 ? '' : 's'} per month. Prizes`

### src/components/MatchChat.tsx

- `matchType: team ? '2v2 Team Match — Total Match Pot' : '1v1 Head-to-Head Wager',` → `matchType: team ? '2v2 Team Match — Total Prize Pool' : '1v1 Head-to-Head Match',`
- `` ? `${money(team.totalPot)} Total Match Pot — Net Team Winnings ${money(match.netPayout)} (Captain ${money(team.captainPayout)} / Teammate ${money(team.teammatePayout)})` `` → `` ? `${money(team.totalPot)} Total Prize Pool — Net Team Prize ${money(match.netPayout)} (Captain ${money(team.captainPayout)} / Teammate ${money(team.teammatePayout)})` ``
- `` ? `${money(match.entryFee)} Wager — Winner Takes ${money(match.netPayout)}` `` → `` ? `${money(match.entryFee)} Entry Fee — Winner Takes ${money(match.netPayout)}` ``
- `<ShieldAlert size={11} /> Stakes / Prize` → `<ShieldAlert size={11} /> Entry / Prize`

### src/components/OnboardingGate.tsx

- `dominate. Your skill. Your rules. Your payout.` → `dominate. Your skill. Your rules. Your prize.`
- `ACH deposits via GoCardless. PayPal &amp; Venmo payouts` → `ACH deposits via GoCardless. PayPal &amp; Venmo withdrawals`
- `<span>Government-issued ID may be requested during payout review.</span>` → `<span>Government-issued ID may be requested during withdrawal review.</span>`

### src/components/OnlineMatchPanel.tsx

- *(added)* → `import { formatNameLabel } from '../lib/terminology';`
- *(added)* → `/** Display label for backend format names; normalizes a legacy first word to "Match". */`
- `* Additive section for /play: create and join real Supabase head-to-head wagers,` → `* Additive section for /play: create and join real Supabase head-to-head matches,`
- `* see your own online wagers, and jump into the live match room. Every money` → `* see your own online matches, and jump into the live match room. Every money`
- `// My wagers state.` → `// My matches state.`
- `setCreateError('Enter a teammate username for a 2v2 wager.');` → `setCreateError('Enter a teammate username for a 2v2 match.');`
- `setNotice('Wager created. Opening the match room…');` → `setNotice('Match created. Opening the match room…');`
- `setCreateError(errorText(error, 'Could not create the wager. Try again.'));` → `setCreateError(errorText(error, 'Could not create the match. Try again.'));`
- `setJoinError({ id: match.id, message: 'Enter a teammate username for this 2v2 wager.' });` → `setJoinError({ id: match.id, message: 'Enter a teammate username for this 2v2 match.' });`
- `setJoinError({ id: match.id, message: errorText(error, 'Could not join this wager.') });` → `setJoinError({ id: match.id, message: errorText(error, 'Could not join this match.') });`
- `setListError(errorText(error, 'Could not cancel this wager.'));` → `setListError(errorText(error, 'Could not cancel this match.'));`
- `<span className="live-dot" /> LIVE WAGERS` → `<span className="live-dot" /> LIVE MATCHES`
- `<h2 id="online-panel-title">Online Wagers</h2>` → `<h2 id="online-panel-title">Online Matches</h2>`
- `Real head-to-head wagers on Supabase. Stakes lock in escrow on entry; the winner is paid` → `Real head-to-head matches on Supabase. Entry fees lock in escrow on entry; the winner is`
- `from the pot minus the platform fee.` → `paid from the prize pool minus the platform fee.`
- `<p>Online wagers are unavailable until the backend is configured.</p>` → `<p>Online matches are unavailable until the backend is configured.</p>`
- `<h3>Sign in to create or join real wagers</h3>` → `<h3>Sign in to create or join real matches</h3>`
- `Create an account to get a profile, a $0 wallet, and play head-to-head for real stakes.` → `Create an account to get a profile, a $0 wallet, and play head-to-head in paid competitions.`
- `<Plus size={16} /> Create a live wager` → `<Plus size={16} /> Create a live match`
- `Your stake locks in escrow until the match settles. Winner gets the pot minus a 10%` → `Your entry fee locks in escrow until the match settles. Winner gets the prize pool minus a 10%`
- `Your stake: <strong>{validFee ? money(myStake) : '—'}</strong>` → `Your entry fee: <strong>{validFee ? money(myStake) : '—'}</strong>`
- `Pot: <strong>{validFee ? money(potPreview) : '—'}</strong>` → `Prize pool: <strong>{validFee ? money(potPreview) : '—'}</strong>`
- `Winner payout: <strong>{validFee ? money(payoutPreview) : '—'}</strong>` → `Winner prize: <strong>{validFee ? money(payoutPreview) : '—'}</strong>`
- `10% platform fee applies to the winner payout` → `10% platform fee applies to the winner prize`
- `{format === '2v2' ? ' · captains stake for the duo' : ''}.` → `{format === '2v2' ? ' · captains cover the duo entry fee' : ''}.`
- `{creating ? 'Locking stake…' : 'Create live wager'}` → `{creating ? 'Locking entry fee…' : 'Create live match'}`
- `<Swords size={16} /> Open wagers` → `<Swords size={16} /> Open matches`
- `<p>No open wagers right now. Create the first one above.</p>` → `<p>No open matches right now. Create the first one above.</p>`
- `{match.format_name || 'Standard'} · {createdTime(match.created_at)}` → `{formatNameLabel(match.format_name)} · {createdTime(match.created_at)}`
- `Pot <strong>{money(match.prize_pool)}</strong>` → `Prize pool <strong>{money(match.prize_pool)}</strong>`
- `<span className="be-own-note">Your wager — waiting for an opponent.</span>` → `<span className="be-own-note">Your match — waiting for an opponent.</span>`
- `` {joining ? 'Locking stake…' : `Join · ${money(match.entry_fee)}`} `` → `` {joining ? 'Locking entry fee…' : `Join · ${money(match.entry_fee)}`} ``
- `<Wallet size={16} /> My wagers` → `<Wallet size={16} /> My matches`
- `<p>You have no online wagers yet. Create one above to get started.</p>` → `<p>You have no online matches yet. Create one above to get started.</p>`
- `` {hasScore ? ` · Score ${match.player1_score}–${match.player2_score}` : ''} · Pot{' '} `` → `` {hasScore ? ` · Score ${match.player1_score}–${match.player2_score}` : ''} · Prize pool{' '} ``

### src/components/PayoutTermsCheck.tsx

- `* The invited teammate must review the custom payout split and tick the box` → `* The invited teammate must review the custom prize split and tick the box`
- `` <strong id={`${id}-title`}>Payout split terms · acceptance required</strong> `` → `` <strong id={`${id}-title`}>Prize split terms · acceptance required</strong> ``
- `<span>I reviewed and accept these payout split terms.</span>` → `<span>I reviewed and accept these prize split terms.</span>`

### src/components/ProfileDrawer.tsx

- `linked gamertags, Twitch ID &amp; payout handles are blacklisted.` → `linked gamertags, Twitch ID &amp; withdrawal handles are blacklisted.`
- `` ? ` · Payout handles ${profile.blacklist.payoutHandles.join(', ')}` `` → `` ? ` · Withdrawal handles ${profile.blacklist.payoutHandles.join(', ')}` ``
- `<h4>PAYOUT IDENTITY</h4>` → `<h4>WITHDRAWAL IDENTITY</h4>`
- `payout.` → `payment.`

### src/components/QuickMatchPanel.tsx

- `// 2v2: selected wager is the Total Match Pot; 1v1 keeps the existing pot math.` → `// 2v2: selected tier is the Total Prize Pool; 1v1 keeps the existing prize-pool math.`
- `// 2v2: open the Match Creation Modal to pick a teammate and payment/payout split.` → `// 2v2: open the Match Creation Modal to pick a teammate and payment/prize split.` (×2)
- `<span className="mm-label">{is2v2 ? 'TOTAL MATCH POT' : 'ENTRY AMOUNT'}</span>` → `<span className="mm-label">{is2v2 ? 'TOTAL PRIZE POOL' : 'ENTRY AMOUNT'}</span>`
- `aria-label={is2v2 ? 'Total Match Pot' : 'Entry amount'}` → `aria-label={is2v2 ? 'Total Prize Pool' : 'Entry amount'}`
- `label: 'Total Pot',` → `label: 'Total Prize Pool',`
- `` hint: `${pctLabel(db.settings.h2hFeePct)} of the ${money(teamMath.totalPot)} total pot`, `` → `` hint: `${pctLabel(db.settings.h2hFeePct)} of the ${money(teamMath.totalPot)} total prize pool`, ``
- `label: 'Net Team Winnings',` → `label: 'Net Team Prize',`
- `` note={`Total Pot = both teams' entries. After the ${pctLabel(db.settings.h2hFeePct)} platform fee, the winning team takes the Net Team Winnings. Split Entry splits it 50/50 (${money(round2(teamMath.netTeamWinnings / 2))} each); Single Payer lets the Captain cover the team entry and set a custom payout split that the teammate must accept.`} `` → `` note={`Total Prize Pool = both teams' entries. After the ${pctLabel(db.settings.h2hFeePct)} platform fee, the winning team takes the Net Team Prize. Split Entry splits it 50/50 (${money(round2(teamMath.netTeamWinnings / 2))} each); Single Payer lets the Captain cover the team entry and set a custom prize split that the teammate must accept.`} ``
- `WINNER PAYOUT <strong className="emerald">{money(winAmount)}</strong>` → `WINNER PRIZE <strong className="emerald">{money(winAmount)}</strong>`
- `POT <strong>{money(h2hPot(config.entryFee))}</strong>` → `PRIZE POOL <strong>{money(h2hPot(config.entryFee))}</strong>`
- `? 'Choose teammate & payout split · 15-min invite'` → `? 'Choose teammate & prize split · 15-min invite'`
- `` ? `${money(config.entryFee)} Total Match Pot · set teammate & split next` `` → `` ? `${money(config.entryFee)} Total Prize Pool · set teammate & split next` ``
- `` `Creating this 2v2 match needs ${money(needed)} from your wallet today (Total Match Pot ${money(totalPot)}). Add funds to lock your side.`, `` → `` `Creating this 2v2 match needs ${money(needed)} from your wallet today (Total Prize Pool ${money(totalPot)}). Add funds to lock your side.`, ``

### src/components/ScoutingModal.tsx

- `<span>NET PAYOUT</span>` → `<span>NET PRIZE</span>`
- `<span className="field-label">NET WINNER PAYOUT</span>` → `<span className="field-label">NET WINNER PRIZE</span>`
- `Total pot {money(pot)} · {pctLabel(db.settings.h2hFeePct)} platform software fee{' '}` → `Total prize pool {money(pot)} · {pctLabel(db.settings.h2hFeePct)} platform software fee{' '}`

### src/components/TeamBreakdownCard.tsx

- `/** Optional content rendered below the note (share slider, payout preview). */` → `/** Optional content rendered below the note (share slider, prize preview). */`

### src/components/TeamMatchModal.tsx

- `* 2v2 Match Creation Modal. The selected Match Wager Amount is the Total Match` → `* 2v2 Match Creation Modal. The selected Match Tier is the Total Prize`
- `* Pot; Team Entry = 50% per side and Per-Player Entry Share = 25%. The existing` → `* Pool; Team Entry = 50% per side and Per-Player Entry Share = 25%. The existing`
- `* platform fee (h2hFeePct) is applied to the pot and never modified here.` → `* platform fee (h2hFeePct) is applied to the prize pool and never modified here.`
- `result.message ?? result.blocked ?? 'Could not create this 2v2 match. Check the teammate and pot amount.';` → `result.message ?? result.blocked ?? 'Could not create this 2v2 match. Check the teammate and prize pool selection.';`
- `<Users size={13} /> 2V2 MATCH CREATION // TOTAL MATCH POT` → `<Users size={13} /> 2V2 MATCH CREATION // TOTAL PRIZE POOL`
- `Your selected Match Wager Amount is the <strong>Total Match Pot</strong>. The existing{' '}` → `Your selected Match Tier sets the <strong>Total Prize Pool</strong>. The existing{' '}`
- `<strong>{feeLabel}</strong> platform fee applies to the pot. Invite your teammate — the match` → `<strong>{feeLabel}</strong> platform fee applies to the prize pool. Invite your teammate — the match`
- `<span className="mm-label">TOTAL MATCH POT (MATCH WAGER AMOUNT)</span>` → `<span className="mm-label">TOTAL PRIZE POOL (MATCH TIER)</span>`
- `<div className="mm-entry-pills team-pot-pills" role="group" aria-label="Total Match Pot">` → `<div className="mm-entry-pills team-pot-pills" role="group" aria-label="Total Prize Pool">`
- `<section className="tm-section tm-split" aria-label="Payment and payout split">` → `<section className="tm-section tm-split" aria-label="Payment and prize split">`
- `<span className="mm-label">PAYMENT &amp; PAYOUT SPLIT</span>` → `<span className="mm-label">PAYMENT &amp; PRIZE SPLIT</span>`
- `<div className="tm-mode-grid" role="radiogroup" aria-label="Payment and payout split mode">` → `<div className="tm-mode-grid" role="radiogroup" aria-label="Payment and prize split mode">`
- `{money(math.totalPot)} total pot). Because both players pay equally, the{' '}` → `{money(math.totalPot)} total prize pool). Because both players pay equally, the{' '}`
- `<b>{money(math.netTeamWinnings)} Net Team Winnings</b> are automatically split 50/50:{' '}` → `<b>{money(math.netTeamWinnings)} Net Team Prize</b> are automatically split 50/50:{' '}`
- `{money(math.totalPot)} total pot). Your teammate pays <b>$0.00</b> today, and you set their` → `{money(math.totalPot)} total prize pool). Your teammate pays <b>$0.00</b> today, and you set their`
- `custom payout percentage below. They must accept the payout split terms before the match is` → `custom prize percentage below. They must accept the prize split terms before the match is`
- `label: 'Total Pot',` → `label: 'Total Prize Pool',`
- `` hint: `${feeLabel} of the ${money(math.totalPot)} total pot`, `` → `` hint: `${feeLabel} of the ${money(math.totalPot)} total prize pool`, ``
- `label: 'Net Team Winnings',` → `label: 'Net Team Prize',`
- `<label htmlFor="tm-share-range">TEAMMATE WINNINGS SHARE</label>` → `<label htmlFor="tm-share-range">TEAMMATE PRIZE SHARE</label>`
- `aria-label="Teammate Winnings Share percent"` → `aria-label="Teammate Prize Share percent"`
- `Split Entry locks a 50/50 split of Net Team Winnings after the {feeLabel} platform fee.` → `Split Entry locks a 50/50 split of Net Team Prize after the {feeLabel} platform fee.`
- `{money(math.totalPot)} Total Pot − {money(math.fee)} fee = {money(math.netTeamWinnings)} · Captain{' '}` → `{money(math.totalPot)} Total Prize Pool − {money(math.fee)} fee = {money(math.netTeamWinnings)} · Captain{' '}`
- `LIVE PAYOUT PREVIEW · {paymentMode === 'split_entry' ? '50/50 ' : ''}AFTER {feeLabel} FEE` → `LIVE PRIZE PREVIEW · {paymentMode === 'split_entry' ? '50/50 ' : ''}AFTER {feeLabel} FEE`
- `Net Team Winnings <strong>{money(math.netTeamWinnings)}</strong> from {money(math.totalPot)}{' '}` → `Net Team Prize <strong>{money(math.netTeamWinnings)}</strong> from {money(math.totalPot)}{' '}`
- `Total Pot` → `Total Prize Pool`

### src/components/TeammateInviteModal.tsx

- `* Total Match Pot + Game Mode, Payment Mode, Your Entry Cost Today and Your` → `* Total Prize Pool + Game Mode, Payment Mode, Your Entry Cost Today and Your`
- `* Payout If You Win after the 10% platform fee × locked Teammate Share %.` → `* Prize If You Win after the 10% platform fee × locked Teammate Prize Share %.`
- `` ? `${team.teammateUsername} must accept the payout split terms before Accept is enabled.` `` → `` ? `${team.teammateUsername} must accept the prize split terms before Accept is enabled.` ``
- `` ? `Payout split locked at Captain ${team.captainSharePct}% / Teammate ${team.teammateSharePct}%.` `` → `` ? `Prize split locked at Captain ${team.captainSharePct}% / Teammate ${team.teammateSharePct}%.` ``
- `label: 'Total Match Pot',` → `label: 'Total Prize Pool',`
- `` hint: `${feeLabel} of the ${money(team.totalPot)} total pot`, `` → `` hint: `${feeLabel} of the ${money(team.totalPot)} total prize pool`, ``
- `label: 'Net Team Winnings',` → `label: 'Net Team Prize',`
- `` : `1 player share — 25% of the ${money(team.totalPot)} total pot${wallet ? ` · Wallet ${money(wallet.balance)}` : ''}`, `` → `` : `1 player share — 25% of the ${money(team.totalPot)} total prize pool${wallet ? ` · Wallet ${money(wallet.balance)}` : ''}`, ``
- `label: 'Your Payout If You Win',` → `label: 'Your Prize If You Win',`
- `` ? `${team.teammateSharePct}% of the ${money(match.netPayout)} net winnings · Captain ${team.captainSharePct}% (${money(team.captainPayout)})` `` → `` ? `${team.teammateSharePct}% of the ${money(match.netPayout)} net prize · Captain ${team.captainSharePct}% (${money(team.captainPayout)})` ``
- `` : `50% of the ${money(match.netPayout)} net winnings · Captain ${team.captainSharePct}% (${money(team.captainPayout)})`, `` → `` : `50% of the ${money(match.netPayout)} net prize · Captain ${team.captainSharePct}% (${money(team.captainPayout)})`, ``
- `{needsTerms ? 'Accept unlocks after you accept the payout split terms.' : 'Accept is enabled.'}` → `{needsTerms ? 'Accept unlocks after you accept the prize split terms.' : 'Accept is enabled.'}`

### src/components/TournamentDuoFlow.tsx

- `accepts{effectivePaymentMode === 'split_entry' ? ' and pays their share' : ' and accepts the payout split terms'}.` → `accepts{effectivePaymentMode === 'split_entry' ? ' and pays their share' : ' and accepts the prize split terms'}.`
- `$0.00 and must accept your custom payout split before the spot locks.` → `$0.00 and must accept your custom prize split before the spot locks.`
- `label: 'Total Pot',` → `label: 'Total Prize Pool',` (×2)
- `` hint: `${breakdown.feeLabel} of the ${money(breakdown.totalPot)} total pot`, `` → `` hint: `${breakdown.feeLabel} of the ${money(breakdown.totalPot)} total prize pool`, `` (×2)
- `<label htmlFor="duo-share-range">TEAMMATE WINNINGS SHARE</label>` → `<label htmlFor="duo-share-range">TEAMMATE PRIZE SHARE</label>`
- `aria-label="Teammate Winnings Share percent"` → `aria-label="Teammate Prize Share percent"`
- `{money(breakdown.totalPot)} Total Pot − {money(breakdown.fee)} fee ={' '}` → `{money(breakdown.totalPot)} Total Prize Pool − {money(breakdown.fee)} fee ={' '}`
- `LIVE PAYOUT PREVIEW · 1ST-PLACE PRIZE · AFTER {breakdown.feeLabel} FEE` → `LIVE PRIZE PREVIEW · 1ST-PLACE PRIZE · AFTER {breakdown.feeLabel} FEE`
- `<em>{singlePayer ? 'must accept payout split terms' : '50/50 split locked'}</em>` → `<em>{singlePayer ? 'must accept prize split terms' : '50/50 split locked'}</em>`
- `` } pays $0.00 on accept and receives ${duoInviteSharePct(invite)}% of the team's net winnings if your team wins — they must accept the payout split terms before the spot locks.`; `` → `` } pays $0.00 on accept and receives ${duoInviteSharePct(invite)}% of the team's net prize if your team wins — they must accept the prize split terms before the spot locks.`; ``
- `` : ` · partner share covered · ${duoInviteSharePct(invite)}% payout share (terms acceptance required)`} · `` → `` : ` · partner share covered · ${duoInviteSharePct(invite)}% prize share (terms acceptance required)`} · ``
- `setError('Review and accept the payout split terms before accepting the invite.');` → `setError('Review and accept the prize split terms before accepting the invite.');`
- `label: 'Your Payout If You Win',` → `label: 'Your Prize If You Win',`
- `? 'Review and accept the payout split terms first.'` → `? 'Review and accept the prize split terms first.'`
- `{split ? ' and your share clears' : needsTerms ? ' the invite and the payout split terms' : ''}.` → `{split ? ' and your share clears' : needsTerms ? ' the invite and the prize split terms' : ''}.`

### src/components/TwitchConnectCard.tsx

- `live on Twitch before a wager starts.` → `live on Twitch before a match starts.`

### src/components/VipModal.tsx

- `* Player-facing VIP Membership modal. Price, tier name, cashback rate, payout` → `* Player-facing VIP Membership modal. Price, tier name, cashback rate, reward`
- `` : `Cash out via PayPal or Venmo as often as you like — ${money(0)} withdrawal fees, every time.`; `` → `` : `Withdraw via PayPal or Venmo as often as you like — ${money(0)} withdrawal fees, every time.`; ``
- `<span>Affiliate payout bucket</span>` → `<span>Affiliate reward bucket</span>`
- `Winnings from matches entered with Play Credits are paid into Available Cash. Sandbox demo:` → `Prizes from matches entered with Play Credits are paid into Available Cash. Sandbox demo:`

### src/components/W9Form.tsx

- `Required for reportable calendar-year winnings or affiliate commissions at or above the` → `Required for reportable calendar-year prizes or affiliate commissions at or above the`

### src/components/WatchScoreboard.tsx

- `` title={`Total pot ${money(pot)} from both entries · ${feePct}% platform fee included`} `` → `` title={`Total prize pool ${money(pot)} from both entries · ${feePct}% platform fee included`} ``
- `<strong>{watchMoney(match.wager)} Wager</strong>` → `<strong>{watchMoney(match.wager)} Entry Fee</strong>`
- `Challenge / Start Wager` → `Challenge / Start Match`
- `` ? `Polls GET /wager/${match.id} (AI referee) every ${POLL_LABEL} while this match is in view.` `` → `` ? `Polls the AI referee match feed every ${POLL_LABEL} while this match is in view.` ``

### src/components/WithdrawModal.tsx

- `// W-9 gate: reportable winnings/commissions at or above the threshold require a Form W-9` → `// W-9 gate: reportable prizes/commissions at or above the threshold require a Form W-9`
- `setError('Complete the amount and payout destination before continuing.');` → `setError('Complete the amount and withdrawal destination before continuing.');`
- `<h2 id="withdraw-title">Cash out your winnings</h2>` → `<h2 id="withdraw-title">Withdraw your prizes</h2>`
- `they are applied first on paid entries and never count toward payouts.` → `they are applied first on paid entries and never count toward withdrawals.`
- `<span className="field-label">Payout method</span>` → `<span className="field-label">Withdrawal method</span>`
- `<div className="method-toggle" role="group" aria-label="Payout method">` → `<div className="method-toggle" role="group" aria-label="Withdrawal method">`
- `<em>Email payout</em>` → `<em>Email withdrawal</em>`
- `<strong>Payout account name must match your account holder.</strong>` → `<strong>Withdrawal account name must match your account holder.</strong>`
- `<b>{accountHolder}</b>. Mismatched names delay or block payout.` → `<b>{accountHolder}</b>. Mismatched names delay or block withdrawal.`
- `Your {currentQuote.taxYear} Net Winnings ({money(currentQuote.netWinnings)}) or` → `Your {currentQuote.taxYear} Net Prizes ({money(currentQuote.netWinnings)}) or`
- `Your {new Date().getFullYear()} Net Winnings ({money(w9Row.netWinnings)}) or` → `Your {new Date().getFullYear()} Net Prizes ({money(w9Row.netWinnings)}) or`
- `<span className="eyebrow">PAYOUT SUMMARY</span>` → `<span className="eyebrow">WITHDRAWAL SUMMARY</span>`
- `<span>Your request is logged in the ledger now. An admin reviews and releases payout.</span>` → `<span>Your request is logged in the ledger now. An admin reviews and releases payment.</span>`
- `<dt>Net payout</dt>` → `<dt>Net withdrawal</dt>`

---

## Frontend — Admin (`src/admin/`)

### src/admin/DisputeResolveDrawer.tsx

- `{dispute.game} · {dispute.format} · {money(dispute.entryFee)} entry · {money(dispute.pot)} pot ·{' '}` → `{dispute.game} · {dispute.format} · {money(dispute.entryFee)} entry · {money(dispute.pot)} prize pool ·{' '}`
- `<Ban size={14} /> Permanent ban + blacklist <em>(gamertags, Twitch ID, payout handles)</em>` → `<Ban size={14} /> Permanent ban + blacklist <em>(gamertags, Twitch ID, withdrawal handles)</em>`
- `blacklists their linked gamertags, Twitch ID and payout handles.` → `blacklists their linked gamertags, Twitch ID and withdrawal handles.`

### src/admin/DisputesModule.tsx

- `` : `The match is finalized in favor of ${dialog.action === 'award_a' ? dialog.dispute.playerA.username : dialog.dispute.playerB.username}, winnings are credited and Skill Rating updates.` `` → `` : `The match is finalized in favor of ${dialog.action === 'award_a' ? dialog.dispute.playerA.username : dialog.dispute.playerB.username}, prizes are credited and Skill Rating updates.` ``
- `<span>Pot {money(item.pot)}</span>` → `<span>Prize pool {money(item.pot)}</span>`
- `<span>POT AT STAKE</span>` → `<span>DISPUTED PRIZE POOL</span>`
- `? 'Support Agents can rule on open cases or escalate. Payouts and settings stay locked.'` → `? 'Support Agents can rule on open cases or escalate. Withdrawals and settings stay locked.'`

### src/admin/FormatBuilder.tsx

- `'Park, MyCourt, or Ante-Up',` → `'Park, MyCourt, or Pro-Am',`

### src/admin/GeoDemoPanel.tsx

- `<option value="dynamic">Dynamic Pot Paid Tournament</option>` → `<option value="dynamic">Dynamic Prize Pool Tournament</option>`

### src/admin/MatchRulesPanel.tsx

- `<small>Default 10. Silent-opponent fallback only — mutual confirmation or a matching score settles instantly with zero wait (H2H payout releases to Available Cash, bracket winner advances, SR updates and 2% VIP Play Credits credit). If the second player never responds, the score auto-confirms at 00:00. Conflicting scores open the Dispute Evidence Modal.</small>` → `<small>Default 10. Silent-opponent fallback only — mutual confirmation or a matching score settles instantly with zero wait (H2H prize releases to Available Cash, bracket winner advances, SR updates and 2% VIP Play Credits credit). If the second player never responds, the score auto-confirms at 00:00. Conflicting scores open the Dispute Evidence Modal.</small>`

### src/admin/MonetizationPanel.tsx

- `subtitle="Owner-only controls for the VIP subscription, play-through cashback, withdrawal perks and the two-tier affiliate program. Changes apply live to player modals, wallet math and payouts, and every save is written to staff_audit_logs with before/after values."` → `subtitle="Owner-only controls for the VIP subscription, play-through cashback, withdrawal perks and the two-tier affiliate program. Changes apply live to player modals, wallet math and reward buckets, and every save is written to staff_audit_logs with before/after values."`
- `title="Cashback rate & payout bucket"` → `title="Cashback rate & reward bucket"`
- `platform cut — capped at that cut per entry, leaving {pctLabel(netFee)} net. The pot is not used as the base.` → `platform cut — capped at that cut per entry, leaving {pctLabel(netFee)} net. The prize pool is not used as the base.`
- `<span>CASHBACK PAYOUT BUCKET</span>` → `<span>CASHBACK REWARD BUCKET</span>`
- `name="Cashback payout bucket"` → `name="Cashback reward bucket"`
- `? 'Recommended: cashback lands in Play Credits and is automatically spent before Available Cash on the next entry. Winnings still convert to Available Cash.'` → `? 'Recommended: cashback lands in Play Credits and is automatically spent before Available Cash on the next entry. Prizes still convert to Available Cash.'`
- `title="Unlock gate, commission & payout buckets"` → `title="Unlock gate, commission & reward buckets"`
- `Default 2.0% of the referred pot (H2H) or entry fee (tournament), paid from the platform cut.` → `Default 2.0% of the referred prize pool (H2H) or entry fee (tournament), paid from the platform cut.`
- `name="Standard affiliate payout bucket"` → `name="Standard affiliate reward bucket"`
- `<span>AFFILIATE COMMISSION PAYOUT BUCKET FOR VIPS</span>` → `<span>AFFILIATE COMMISSION REWARD BUCKET FOR VIPS</span>`
- `name="VIP affiliate payout bucket"` → `name="VIP affiliate reward bucket"`
- `paid H2H match ({pctLabel(draft.affiliateCommissionPct)} of the pot, when the score is confirmed) or a paid` → `paid H2H match ({pctLabel(draft.affiliateCommissionPct)} of the prize pool, when the score is confirmed) or a paid`

### src/admin/OverviewModule.tsx

- `// Includes pending_teammate Captain escrow and 2v2 Total Match Pot escrow.` → `// Includes pending_teammate Captain escrow and 2v2 Total Prize Pool escrow.`
- `{allowed('payouts.review') && <span className="adm-mini-tag">Payout Queue</span>}` → `{allowed('payouts.review') && <span className="adm-mini-tag">Withdrawal Queue</span>}`
- `subtitle="Computed from the wallet ledger, escrow in open matches and tournament entries, and paid payout records."` → `subtitle="Computed from the wallet ledger, escrow in open matches and tournament entries, and paid withdrawal records."`
- `sub="Open H2H pots + tournament entries"` → `sub="Open H2H prize pools + tournament entries"`
- `label="PAYOUTS SENT"` → `label="PRIZES & WITHDRAWALS PAID"`
- `sub="Winnings + paid withdrawals"` → `sub="Prizes + paid withdrawals"`
- `<strong>{highValuePayouts.length}</strong> payout{highValuePayouts.length === 1 ? '' : 's'} above{' '}` → `<strong>{highValuePayouts.length}</strong> withdrawal{highValuePayouts.length === 1 ? '' : 's'} above{' '}`
- `<em>Open payout queue →</em>` → `<em>Open withdrawal queue →</em>`
- `subtitle="Support Agents see queue counts only. Treasury, settings and payouts stay restricted."` → `subtitle="Support Agents see queue counts only. Treasury, settings and withdrawals stay restricted."`

### src/admin/PayoutSplitEditor.tsx

- `* Shared paid-places + payout-percentage editor used by tournament creation` → `* Shared paid-places + prize-percentage editor used by tournament creation`
- `` aria-label={`${ordinal(index + 1)} place payout percentage`} `` → `` aria-label={`${ordinal(index + 1)} place prize percentage`} ``

### src/admin/PayoutsModule.tsx

- `` ? `Approve ${money(dialog.item.amount)} payout for ${label(dialog.item)}?` `` → `` ? `Approve ${money(dialog.item.amount)} withdrawal for ${label(dialog.item)}?` ``
- `` : `Mark ${money(dialog.item.net)} payout to ${label(dialog.item)} as paid?` `` → `` : `Mark ${money(dialog.item.net)} withdrawal to ${label(dialog.item)} as paid?` ``
- `` ? `The ${dialog.item.method === 'paypal' ? 'PayPal' : 'Venmo'} payout to ${dialog.item.destination} is approved for release (net ${money(dialog.item.net)} after the ${money(dialog.item.fee)} fee).` `` → `` ? `The ${dialog.item.method === 'paypal' ? 'PayPal' : 'Venmo'} withdrawal to ${dialog.item.destination} is approved for release (net ${money(dialog.item.net)} after the ${money(dialog.item.fee)} fee).` ``
- `` ? `High-value payout: only the Owner can release payouts above ${money(threshold)}. Marking paid closes the request and finalizes the wallet ledger.` `` → `` ? `High-value withdrawal: only the Owner can release withdrawals above ${money(threshold)}. Marking paid closes the request and finalizes the wallet ledger.` ``
- `: 'The request is marked Paid, the wallet ledger entry becomes Completed and the payout is recorded as sent.'` → `: 'The request is marked Paid, the wallet ledger entry becomes Completed and the withdrawal is recorded as sent.'`
- `? 'Approve payout'` → `? 'Approve withdrawal'`
- `<em className="adm-stat-sub">Completed PayPal / Venmo payouts</em>` → `<em className="adm-stat-sub">Completed PayPal / Venmo withdrawals</em>`
- `High-dollar payouts (&gt; {money(threshold)}) require Owner final approval.` → `High-dollar withdrawals (&gt; {money(threshold)}) require Owner final approval.`
- `You are viewing as {isOwner ? 'Owner — you hold final approval on high-dollar payouts.' : 'Manager — you can approve standard payouts, send high-value requests to the Owner and release standard approved payouts.'}` → `You are viewing as {isOwner ? 'Owner — you hold final approval on high-dollar withdrawals.' : 'Manager — you can approve standard withdrawals, send high-value requests to the Owner and release standard approved withdrawals.'}`
- `eyebrow="PAYOUT QUEUE // PAYPAL & VENMO"` → `eyebrow="WITHDRAWAL QUEUE // PAYPAL & VENMO"`
- `<div className="adm-chip-row" role="tablist" aria-label="Payout queue filter">` → `<div className="adm-chip-row" role="tablist" aria-label="Withdrawal queue filter">`
- `title={filter === 'action' ? 'Nothing needs action in the payout queue.' : 'No requests in this view.'}` → `title={filter === 'action' ? 'Nothing needs action in the withdrawal queue.' : 'No requests in this view.'}`
- `hint="Player withdrawal requests and staff payout requests appear here."` → `hint="Player withdrawal requests and staff withdrawal requests appear here."`
- `<span>NET PAYOUT</span>` → `<span>NET WITHDRAWAL</span>`
- `<ShieldAlert size={14} /> Form W-9 required before approval — Net Winnings{' '}` → `<ShieldAlert size={14} /> Form W-9 required before approval — Net Prizes{' '}`
- `<ShieldCheck size={14} /> High-value payout — only the Owner can release it.` → `<ShieldCheck size={14} /> High-value withdrawal — only the Owner can release it.`
- `title={w9Block ? 'Collect Form W-9 in Treasury & CPA Tax before releasing this payout.' : undefined}` → `title={w9Block ? 'Collect Form W-9 in Treasury & CPA Tax before releasing this withdrawal.' : undefined}`
- `? 'Review note — why is this payout being rejected? (sent to the player, written to the audit log)'` → `? 'Review note — why is this withdrawal being rejected? (sent to the player, written to the audit log)'`
- `: 'Review note — why is this payout being approved / released? (written to the audit log)'` → `: 'Review note — why is this withdrawal being approved / released? (written to the audit log)'`
- `return result.ok ? null : result.error ?? 'Could not update the payout request.';` → `return result.ok ? null : result.error ?? 'Could not update the withdrawal request.';`

### src/admin/SettingsModule.tsx

- `subtitle="Applied live to match creator previews, pots, payouts, tournament pools and prize breakdowns."` → `subtitle="Applied live to match creator previews, prize pools, prizes, tournament pools and prize breakdowns."`
- `$100 entry → {money(pot)} pot → fee {money(h2hFee)} → winner {money(h2hNet)}` → `$100 entry → {money(pot)} prize pool → fee {money(h2hFee)} → winner {money(h2hNet)}`
- `hint="Default 10%. Taken from the head-to-head pot."` → `hint="Default 10%. Taken from the head-to-head prize pool."`
- `subtitle="Applied to the withdraw modal, fee allowance and payout approval workflow."` → `subtitle="Applied to the withdraw modal, fee allowance and withdrawal approval workflow."`
- `title="Payout & deposit ceilings"` → `title="Withdrawal & deposit ceilings"`

### src/admin/StreamSandboxPanel.tsx

- `payout: 'PAYOUT',` → `payout: 'PRIZE',`
- `<span>Playback, scoring, AI ticks and payouts are frozen.</span>` → `<span>Playback, scoring, AI ticks and prize releases are frozen.</span>`
- `// WatchScoreboard takes the per-side stake and shows 2 × wager as the pot.` → `// WatchScoreboard takes the per-side entry fee and shows 2 × entry fee as the prize pool.`
- `? 'Win held — pass all anti-cheat checks to release the payout, or press Reset & Clear.'` → `? 'Win held — pass all anti-cheat checks to release the prize, or press Reset & Clear.'`
- `toast('Sandbox preview only — no wager was created and no funds moved.', 'info');` → `toast('Sandbox preview only — no match was created and no funds moved.', 'info');`
- `title: 'Preview winner CTA clicked · no wager created',` → `title: 'Preview winner CTA clicked · no match created',`
- `subtitle="Paste any two Twitch live channels or recorded VOD / Highlight links, pick a game, format card, rule pills and win condition from the H2H Format Builder, and audit live points, anti-cheat gates, payout math and raw AI endpoint JSON. This sandbox never touches real wallets, matches, escrow or payouts."` → `subtitle="Paste any two Twitch live channels or recorded VOD / Highlight links, pick a game, format card, rule pills and win condition from the H2H Format Builder, and audit live points, anti-cheat gates, prize math and raw AI endpoint JSON. This sandbox never touches real wallets, matches, escrow or prize payments."`
- `WAGER AMOUNT ($) · PER PLAYER` → `ENTRY FEE ($) · PER PLAYER`
- `? 'Stakes are locked for this test session. Press Reset & Clear to change them.'` → `? 'Entry fees are locked for this test session. Press Reset & Clear to change them.'` (×2)
- `` ? `${payout.playersPerSide}v${payout.playersPerSide} = ${payout.totalPlayers} players × wager.` `` → `` ? `${payout.playersPerSide}v${payout.playersPerSide} = ${payout.totalPlayers} players × entry fee.` ``
- `: '1v1 = 2 players × wager.'` → `: '1v1 = 2 players × entry fee.'`
- `: 'Default 10%. Fee comes out of the Total Pot.'}` → `: 'Default 10%. Fee comes out of the Total Prize Pool.'}`
- `<span>TOTAL POT</span>` → `<span>TOTAL PRIZE POOL</span>` (×2)
- `<span>WINNER PAYOUT</span>` → `<span>WINNER PRIZE</span>`
- `<strong>stream.offline auto-lock is engaged.</strong> Playback, scoring, AI ticks and payouts are frozen.` → `<strong>stream.offline auto-lock is engaged.</strong> Playback, scoring, AI ticks and prize releases are frozen.`
- `Winner banner, leader highlight, wager stakes and payout all reuse <code>WatchScoreboard</code> from{' '}` → `Winner banner, leader highlight, entry fees and prize all reuse <code>WatchScoreboard</code> from{' '}`
- `<code>/watch</code>. “Challenge / Start Wager” is preview-only here: a click never creates a wager or moves` → `<code>/watch</code>. “Challenge / Start Match” is preview-only here: a click never creates a match or moves`
- `subtitle="Step-by-step point math, manual triggers, anti-cheat gates, raw AI endpoint responses and the timestamped payout audit trail."` → `subtitle="Step-by-step point math, manual triggers, anti-cheat gates, raw AI endpoint responses and the timestamped prize audit trail."`
- `Scoring, playback, AI ticks and payouts are frozen. Set Twitch Stream Online Status to Pass, then` → `Scoring, playback, AI ticks and prize releases are frozen. Set Twitch Stream Online Status to Pass, then`
- `{slotLabel(runtime.heldWinnerSlot)} reached the win condition, but the Winner Banner and payout are` → `{slotLabel(runtime.heldWinnerSlot)} reached the win condition, but the Winner Banner and prize are`
- `Total Pot {money(payout.totalPot)} · {payout.feePct}% Platform Fee Retained{' '}` → `Total Prize Pool {money(payout.totalPot)} · {payout.feePct}% Platform Fee Retained{' '}`
- `{money(payout.feeAmount)} · Net Winner Payout {money(payout.netWinnerPayout)}` → `{money(payout.feeAmount)} · Net Winner Prize {money(payout.netWinnerPayout)}`
- `<div className="sbs-payout-strip" aria-label="Live payout math">` → `<div className="sbs-payout-strip" aria-label="Live prize math">`
- `<span>NET WINNER PAYOUT</span>` → `<span>NET WINNER PRIZE</span>`
- `{money(payout.totalPot)} Total Pot → {money(payout.netWinnerPayout)} winner side →{' '}` → `{money(payout.totalPot)} Total Prize Pool → {money(payout.netWinnerPayout)} winner side →{' '}`
- `Playback, scoring, AI simulation and payout release are blocked. Set Twitch Stream Online Status` → `Playback, scoring, AI simulation and prize release are blocked. Set Twitch Stream Online Status`
- `Winner Banner and final payout split.` → `Winner Banner and final prize split.`
- `scores, rules, anti-cheat states and wager math. Relative paths use this site’s origin; full URLs need` → `scores, rules, anti-cheat states and entry fee math. Relative paths use this site’s origin; full URLs need`
- `writes wallets, matches, escrow, disputes or payouts. Full Auto-Simulation is a paced estimate — it does not read` → `writes wallets, matches, escrow, disputes or prize payments. Full Auto-Simulation is a paced estimate — it does not read`

### src/admin/TeamModules.tsx

- `percentages, payouts, disputes and platform settings stay locked.` → `percentages, withdrawals, disputes and platform settings stay locked.`
- `{money(db.settings.minWithdrawal)} and high-dollar payout approval above{' '}` → `{money(db.settings.minWithdrawal)} and high-dollar withdrawal approval above{' '}`

### src/admin/TournamentBuilderPanel.tsx

- `if (!split || split.length === 0) return 'No payout split';` → `if (!split || split.length === 0) return 'No prize split';`
- `` subtitle={`Every tournament on the platform runs as a Win-and-Advance Single-Elimination bracket. Configure reusable bracket templates for all ${db.games.length} titles: pick a game, bracket mode (1v1 Solo Bracket or 2v2 Duo Team Bracket for Warzone, … The bracket starts with all registered teams at the scheduled start time (minimum 2) — capacity does not need to fill.`} `` → `` subtitle={`Every tournament on the platform runs as a Win-and-Advance Single-Elimination bracket. Configure reusable bracket templates for all ${db.games.length} titles: pick a game, bracket mode (1v1 Solo Bracket or 2v2 Duo Team Bracket for Warzone, … The bracket starts with all registered teams at the scheduled start time (minimum 2) — capacity does not need to fill.`} ``
- `Payout: {payoutSplitLabel(tpl.payoutSplit)} · Win-and-Advance Single Elimination` → `Prize split: {payoutSplitLabel(tpl.payoutSplit)} · Win-and-Advance Single Elimination`
- `` setError(`Payout split needs between 1 and ${MAX_PAID_PLACES} paid places.`); `` → `` setError(`Prize split needs between 1 and ${MAX_PAID_PLACES} paid places.`); ``
- `setError('Payout split must add up to 100%.');` → `setError('Prize split must add up to 100%.');`
- `<span>TOP-PLACE PAYOUT SPLIT % *</span>` → `<span>TOP-PLACE PRIZE SPLIT % *</span>`
- `<span className="field-label">PAYOUT SPLIT · {payoutSplit.length} PAID</span>` → `<span className="field-label">PRIZE SPLIT · {payoutSplit.length} PAID</span>`

### src/admin/TournamentRulesPanel.tsx

- `(free entry, $0, with the fixed cash prize funded by the platform), with Top-Place Payout Splits for 1st,` → `(free entry, $0, with the fixed cash prize funded by the platform), with Top-Place Prize Splits for 1st,`

### src/admin/TournamentsModule.tsx

- `: 'Pick a saved bracket template to auto-load Format Card, bracket size, prize structure and payout split. You can also click + Create Tournament above to browse templates.'}` → `: 'Pick a saved bracket template to auto-load Format Card, bracket size, prize structure and prize split. You can also click + Create Tournament above to browse templates.'}`
- `<span>TOP-PLACE PAYOUT SPLIT {form.templateId ? '· LOADED FROM TEMPLATE (EDITABLE)' : ''}</span>` → `<span>TOP-PLACE PRIZE SPLIT {form.templateId ? '· LOADED FROM TEMPLATE (EDITABLE)' : ''}</span>`
- `Duo Team), Format Card, max team capacity (any number from 2 to 10,000), prize structure and payout split.` → `Duo Team), Format Card, max team capacity (any number from 2 to 10,000), prize structure and prize split.`

### src/admin/TreasuryPanel.tsx

- `payout API costs is safe to sweep to the Operating account.` → `withdrawal API costs is safe to sweep to the Operating account.`
- `<em>Strike fines collected + non-free withdrawal fees on paid payouts</em>` → `<em>Strike fines collected + non-free withdrawal fees on paid withdrawals</em>`
- `<span className="tr-sign minus">−</span> Redeemed VIP Play-Credit Cashback &amp; Payout` → `<span className="tr-sign minus">−</span> Redeemed VIP Play-Credit Cashback &amp; Withdrawal`
- `API Fees ({money(db.treasury.payoutApiFee)}/payout)` → `API Fees ({money(db.treasury.payoutApiFee)}/withdrawal)`
- `Cashback {money(current.cashbackRedeemed)} + {current.payoutCount} payout` → `Cashback {money(current.cashbackRedeemed)} + {current.payoutCount} withdrawal`
- `subtitle="Each month shows Gross Fees & Subscriptions, Affiliate/Cashback/Payout Deductions, Net Profit Yours to Take Out, the End-of-Month Player Custody Reserve Required, and whether the profit is still Available to Transfer or already Transferred."` → `subtitle="Each month shows Gross Fees & Subscriptions, Affiliate/Cashback/Withdrawal Deductions, Net Profit Yours to Take Out, the End-of-Month Player Custody Reserve Required, and whether the profit is still Available to Transfer or already Transferred."`
- `<th scope="col">Affiliate / Cashback / Payout Deductions</th>` → `<th scope="col">Affiliate / Cashback / Withdrawal Deductions</th>`
- `<td data-label="Affiliate / Cashback / Payout Deductions">` → `<td data-label="Affiliate / Cashback / Withdrawal Deductions">`
- `{money(row.cashbackRedeemed)} · Payout API {money(row.payoutApiFees)}` → `{money(row.cashbackRedeemed)} · Withdrawal API {money(row.payoutApiFees)}`
- `subtitle="Tracks every user's calendar-year Net Winnings (Total Cash Payouts − Total Cash Entry Fees) and Total Affiliate Commissions Earned. When either reaches the Owner-configured threshold, the account is flagged W-9 Required and a digital Form W-9 (Legal Name, Address, SSN/EIN last 4) must be on file before the next withdrawal can be approved."` → `subtitle="Tracks every user's calendar-year Net Prizes (Total Cash Prizes − Total Cash Entry Fees) and Total Affiliate Commissions Earned. When either reaches the Owner-configured threshold, the account is flagged W-9 Required and a digital Form W-9 (Legal Name, Address, SSN/EIN last 4) must be on file before the next withdrawal can be approved."`
- `Net Winnings feeds 1099-MISC · Affiliate Commissions feed 1099-NEC · Threshold editable` → `Net Prizes feed 1099-MISC · Affiliate Commissions feed 1099-NEC · Threshold editable`
- `<th scope="col">Total Cash Payouts</th>` → `<th scope="col">Total Cash Prizes</th>`
- `<th scope="col">Net Winnings (1099-MISC)</th>` → `<th scope="col">Net Prizes (1099-MISC)</th>`
- `<td data-label="Total Cash Payouts">{money(row.totalCashPayouts)}</td>` → `<td data-label="Total Cash Prizes">{money(row.totalCashPayouts)}</td>`
- `<td data-label="Net Winnings (1099-MISC)">` → `<td data-label="Net Prizes (1099-MISC)">`
- `approved or released in the Payouts queue or on player withdrawal requests until a Form W-9` → `approved or released in the Withdrawals queue or on player withdrawal requests until a Form W-9`
- `title="W-9 reporting threshold & payout API fee"` → `title="W-9 reporting threshold & withdrawal API fee"`
- `Default $600.00. When Net Winnings or Affiliate Commissions reach this amount, the` → `Default $600.00. When Net Prizes or Affiliate Commissions reach this amount, the`
- `<span className="eyebrow">PAYOUT API FEE</span>` → `<span className="eyebrow">WITHDRAWAL API FEE</span>`
- `aria-label="Payout API fee per payout (USD)"` → `aria-label="Withdrawal API fee per withdrawal (USD)"`
- `<em>per payout</em>` → `<em>per withdrawal</em>`
- `Default $0.25 per completed payout, deducted from Owner profit each month.` → `Default $0.25 per completed withdrawal, deducted from Owner profit each month.`
- `: 'Using defaults: $600.00 W-9 threshold · $0.25 payout API fee'}` → `: 'Using defaults: $600.00 W-9 threshold · $0.25 withdrawal API fee'}`
- `payout cost is available.` → `withdrawal cost is available.`
- `<dt>Net Winnings (1099-MISC)</dt>` → `<dt>Net Prizes (1099-MISC)</dt>`
- `` ? `This updates the W-9 reporting threshold (${money(db.treasury.w9Threshold)} → ${money(settingsDraft.w9Threshold)}) and payout API fee (${money(db.treasury.payoutApiFee)} → ${money(settingsDraft.payoutApiFee)}) live across the W-9 gate, Custody card, Owner profit card, ledger and CSV exports.` `` → `` ? `This updates the W-9 reporting threshold (${money(db.treasury.w9Threshold)} → ${money(settingsDraft.w9Threshold)}) and withdrawal API fee (${money(db.treasury.payoutApiFee)} → ${money(settingsDraft.payoutApiFee)}) live across the W-9 gate, Custody card, Owner profit card, ledger and CSV exports.` ``

### src/admin/TwitchDisputeReview.tsx

- *(added)* → `import { formatNameLabel } from '../lib/terminology';`
- `` return row.format_name || `${row.format} · standard rules`; `` → `` return formatNameLabel(row.format_name, `${row.format} · standard rules`); ``
- `subtitle="Verified Twitch accounts, live stream snapshots, mid-match disconnect alerts and clickable VOD jump links for real wagers. One-click resolution writes to the audit log and settles the escrowed pot."` → `subtitle="Verified Twitch accounts, live stream snapshots, mid-match disconnect alerts and clickable VOD jump links for real matches. One-click resolution writes to the audit log and settles the escrowed prize pool."`
- `title="No Twitch-verified wagers yet."` → `title="No Twitch-verified matches yet."`
- `{row.game_title} · {row.format_name || row.format}` → `{row.game_title} · {formatNameLabel(row.format_name, row.format)}`
- `Stream disconnect detected mid-match. Automatic payout is frozen until this case is resolved.` → `Stream disconnect detected mid-match. Automatic prize release is frozen until this case is resolved.`
- `<span>POT</span>` → `<span>PRIZE POOL</span>`
- `? 'Both entry stakes are refunded and the match is voided. Linked Twitch disconnect flags are resolved.'` → `? 'Both entry fees are refunded and the match is voided. Linked Twitch disconnect flags are resolved.'`
- `: 'The match is finalized in favor of the selected player. The pot is paid minus the platform fee and the disconnect flag is resolved.'` → `: 'The match is finalized in favor of the selected player. The prize pool is paid minus the platform fee and the disconnect flag is resolved.'`

---

## Frontend — Library, Data, Context, Types (`src/lib/`, `src/data/`, `src/context/`, `src/types.ts`)

### src/context/AppContext.tsx

- *(added)* → `import { normalizeLegacyDatabaseCopy } from '../lib/terminology';`
- `/** Owner-only: edit the W-9 reporting threshold and payout API fee. */` → `/** Owner-only: edit the W-9 reporting threshold and withdrawal API fee. */`
- `/** 2v2 Match Creation Modal: Total Match Pot escrow + teammate invite in PENDING_TEAMMATE. */` → `/** 2v2 Match Creation Modal: Total Prize Pool escrow + teammate invite in PENDING_TEAMMATE. */`
- `* Single Payer (captain covers) requires the teammate to accept the payout split terms first.` → `* Single Payer (captain covers) requires the teammate to accept the prize split terms first.`
- `* Single Payer (captain covers) requires the partner to accept the payout split terms first.` → `* Single Payer (captain covers) requires the partner to accept the prize split terms first.`
- `// Heal saved 2v2 splits so every Split Entry match is 50/50 of Net Team Winnings after the fee.` → `// Heal saved 2v2 splits so every Split Entry match is 50/50 of Net Team Prize after the fee.`
- *(added)* → `// Saved records from before the skill-competition copy update keep their ids,`
- *(added)* → `// keys and balances; only their free-text wording is refreshed.`
- *(added)* → `normalizeLegacyDatabaseCopy(parsed);`
- `/** 2v2 team details: pot is the Total Match Pot (selected wager), not 2 × entryFee. */` → `/** 2v2 team details: the pot field holds the Total Prize Pool (selected entry tier), not 2 × entryFee. */`
- `* Captain's escrowed stake (same value as match.entryFee for 1v1 matches).` → `* Captain's escrowed entry fee (same value as match.entryFee for 1v1 matches).`
- `/** Win toast payout note: 2v2 splits go to Captain + Teammate wallets automatically. */` → `/** Win toast prize note: 2v2 splits go to Captain + Teammate wallets automatically. */`
- `` detail: `${game.shortName} · ${match.roomCode} · vs ${opponent?.username ?? 'opponent'} · both players agreed before play${match.team ? ` · 2v2 Total Pot ${money(match.team.totalPot)}` : ''}${match.team && teammateRefund > 0 ? ` · teammate ${match.team.teammateUsername} Split Entry share ${money(teammateRefund)} returned to their wallet` : ''}`, `` → `` detail: `${game.shortName} · ${match.roomCode} · vs ${opponent?.username ?? 'opponent'} · both players agreed before play${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''}${match.team && teammateRefund > 0 ? ` · teammate ${match.team.teammateUsername} Split Entry share ${money(teammateRefund)} returned to their wallet` : ''}`, ``
- `// Submit payout request runs a fresh geo-check before request_withdrawal.` → `// Submit withdrawal request runs a fresh geo-check before request_withdrawal.`
- `* 15-minute invite timer and stores the locked payout split on the match record.` → `* 15-minute invite timer and stores the locked prize split on the match record.`
- `return { ok: false, reason: 'invalid', message: 'Choose a valid Total Match Pot.' };` → `return { ok: false, reason: 'invalid', message: 'Choose a valid Total Prize Pool.' };`
- `return { ok: false, reason: 'invalid', message: 'Choose a Total Match Pot from the available tiers.' };` → `return { ok: false, reason: 'invalid', message: 'Choose a Total Prize Pool from the available tiers.' };`
- `return { ok: false, reason: 'invalid', message: 'Choose a payment and payout split mode.' };` → `return { ok: false, reason: 'invalid', message: 'Choose a payment and prize split mode.' };`
- `message: 'Teammate Winnings Share must be between 0% and 50%.',` → `message: 'Teammate Prize Share must be between 0% and 50%.',` (×2)
- `// Per-player entry share (25% of pot). The match pot is the Total Match Pot.` → `// Per-player entry share (25% of prize pool). The match prize pool is the Total Prize Pool.`
- `` `${input.format} · Total Pot ${money(math.totalPot)} · ${payDescription} · teammate ${teammate.username} invited (${TEAM_INVITE_MINS}-min timer) · ${roomCode}`, `` → `` `${input.format} · Total Prize Pool ${money(math.totalPot)} · ${payDescription} · teammate ${teammate.username} invited (${TEAM_INVITE_MINS}-min timer) · ${roomCode}`, ``
- `` message: `${team.teammateUsername} must review and accept the payout split terms before the invite can be accepted.`, `` → `` message: `${team.teammateUsername} must review and accept the prize split terms before the invite can be accepted.`, ``
- `// Lock the payout split percentages and exact dollar amounts on the match record.` → `// Lock the prize split percentages and exact dollar amounts on the match record.`
- `// Split Entry is always 50/50 of Net Team Winnings after the platform fee.` → `// Split Entry is always 50/50 of Net Team Prize after the platform fee.`
- `// Display entry = per-player share; pot math uses Total Match Pot.` → `// Display entry = per-player share; prize-pool math uses the Total Prize Pool.`
- `` const chatBody = `${teammate.username} accepted the 2v2 teammate invite. ${entryNote}Payout split locked: Captain ${payoutSplit.captainSharePct}% (${money(payoutSplit.captainPayout)}) / Teammate ${payoutSplit.teammateSharePct}% (${money(payoutSplit.teammatePayout)}) after the ${pctLabel(current.settings.h2hFeePct)} fee. ${statusNote}`; `` → `` const chatBody = `${teammate.username} accepted the 2v2 teammate invite. ${entryNote}Prize split locked: Captain ${payoutSplit.captainSharePct}% (${money(payoutSplit.captainPayout)}) / Teammate ${payoutSplit.teammateSharePct}% (${money(payoutSplit.teammatePayout)}) after the ${pctLabel(current.settings.h2hFeePct)} fee. ${statusNote}`; ``
- `` const detail = `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Pot ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${match.team && restored.amount > 0 ? ` · teammate ${match.team.teammateUsername} share ${money(restored.amount)} returned` : ''}`; `` → `` const detail = `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${match.team && restored.amount > 0 ? ` · teammate ${match.team.teammateUsername} share ${money(restored.amount)} returned` : ''}`; ``
- `` : `Single Payer — captain covers the full team entry ${money(teamEntryFee)} for @${partner.username}; teammate payout share ${teammateSharePct}% of net winnings (terms acceptance required)` `` → `` : `Single Payer — captain covers the full team entry ${money(teamEntryFee)} for @${partner.username}; teammate prize share ${teammateSharePct}% of net prize (terms acceptance required)` ``
- `` : `Covered by @${current.profile.username} — you will receive ${teammateSharePct}% of the team's net winnings if you win; review and accept the payout split terms when you accept.` `` → `` : `Covered by @${current.profile.username} — you will receive ${teammateSharePct}% of the team's net prize if you win; review and accept the prize split terms when you accept.` ``
- `` body: `Invite Sent to @${partner.username} for ${tournament.title}. ${holdLabel}. ${paymentMode === 'captain_covers' ? `Payout split: teammate ${teammateSharePct}% / captain ${round2(100 - teammateSharePct)}% of net winnings — @${partner.username} mu … e hold is refunded 100% if @${partner.username} declines, the invite expires, or the tournament fills or starts first.`, `` → `` body: `Invite Sent to @${partner.username} for ${tournament.title}. ${holdLabel}. ${paymentMode === 'captain_covers' ? `Prize split: teammate ${teammateSharePct}% / captain ${round2(100 - teammateSharePct)}% of net prize — @${partner.username} must a … e hold is refunded 100% if @${partner.username} declines, the invite expires, or the tournament fills or starts first.`, ``
- `` message: `@${invite.teammateUsername} must review and accept the payout split terms before the bracket spot can be locked.`, `` → `` message: `@${invite.teammateUsername} must review and accept the prize split terms before the bracket spot can be locked.`, ``
- `` : `captain covered the full ${money(invite.captainDue)} team entry · partner accepted ${lockedSharePct}% payout split terms`; `` → `` : `captain covered the full ${money(invite.captainDue)} team entry · partner accepted ${lockedSharePct}% prize split terms`; ``
- `// before the payout request is submitted.` → `// before the withdrawal request is submitted.`
- `if (!wager) return { ok: false, error: 'Choose a wager or entry option.' };` → `if (!wager) return { ok: false, error: 'Choose an entry option.' };`

### src/data/chatSeed.ts

- `{ gameId: 'bo7', authorId: 'p_rogue', authorName: 'RogueTide', body: '1v1 Search & Destroy scrims — no wager, just practice.', minutesAgo: 16 },` → `{ gameId: 'bo7', authorId: 'p_rogue', authorName: 'RogueTide', body: '1v1 Search & Destroy scrims — no entry fee, just practice.', minutesAgo: 16 },`
- `` body: `Lobby code: ${match.roomCode}. Ready when you are — good luck!`, `` → `` body: `Lobby code: ${match.roomCode}. Ready when you are — good games!`, ``

### src/data/gameCatalog.ts

- `['MyPark / Ante-Up', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],` → `['MyPark / MyCourt', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],`
- `'MyPark / Ante-Up 1v1 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',` → `'MyPark / MyCourt 1v1 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',`
- `['MyPark / Ante-Up', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],` → `['MyPark / MyCourt', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty'],`
- `'MyPark / Ante-Up 2v2 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',` → `'MyPark / MyCourt 2v2 MyPark Court run. 5-minute quarters on Hall of Fame difficulty.',`

### src/data/platformSeed.ts

- `/* ---------------- Payout queue (other players; user's own stays in player wallet) ---------------- */` → `/* ---------------- Withdrawal queue (other players; user's own stays in player wallet) ---------------- */`
- `reviewNote: 'KYC verified, fair-play score 93. Standard payout.',` → `reviewNote: 'KYC verified, fair-play score 93. Standard withdrawal.',`
- `reviewNote: 'Standard payout released.',` → `reviewNote: 'Standard withdrawal released.',`
- `'GlitchMamba reported 71 team kills. My squad counted 64 on stream, and their VOD link now returns 404. Requesting a VOD check before payout.',` → `'GlitchMamba reported 71 team kills. My squad counted 64 on stream, and their VOD link now returns 404. Requesting a VOD check before prize release.',`
- `['Change PayPal payout email', 'TitanFury', 'Email', 'Normal', 'resolved', 's_support1', 'Jules Park', 320, 5],` → `['Change PayPal withdrawal email', 'TitanFury', 'Email', 'Normal', 'resolved', 's_support1', 'Jules Park', 320, 5],`
- `reason: 'KYC verified, fair-play score 93. Standard payout.',` → `reason: 'KYC verified, fair-play score 93. Standard withdrawal.',`

### src/data/seed.ts

- `// Same computation as the live engine so the Prize tab and payouts never diverge.` → `// Same computation as the live engine so the Prize tab and prizes never diverge.`
- `title: 'Match winnings · EA FC',` → `title: 'Match prize · EA FC',`
- `detail: 'EA FC match pot · $50.00',` → `detail: 'EA FC match prize pool · $50.00',`
- `title: 'Tournament winnings · Battlefield Ascension Cup',` → `title: 'Tournament prize · Battlefield Ascension Cup',`
- `detail: '2nd place · prize pool payout',` → `detail: '2nd place · cash prize',`
- `title: 'Tournament winnings · Spring Showdown Cup',` → `title: 'Tournament prize · Spring Showdown Cup',`
- `detail: '1st place · prize pool payout',` → `detail: '1st place · cash prize',`
- `'Record every match in 720p or higher. Keep your Twitch VOD or local clip until payouts settle.',` → `'Record every match in 720p or higher. Keep your Twitch VOD or local clip until prizes are paid.',`
- `'A 16-player Sunday cup reserved for Gold tier and below. Six-minute halves, Tactical Defending, and a 60/25/15 payout split.',` → `'A 16-player Sunday cup reserved for Gold tier and below. Six-minute halves, Tactical Defending, and a 60/25/15 prize split.',`

### src/data/watchSeed.ts

- `* Sample cards for the public /watch feed: 4 realistic wagers across Call of Duty: Warzone,` → `* Sample cards for the public /watch feed: 4 realistic matches across Call of Duty: Warzone,`
- `* Wager math matches the arena: $X wager each → $2X pot → existing 10% H2H fee.` → `* Entry-fee math matches the arena: $X entry fee each → $2X prize pool → existing 10% H2H fee.`

### src/lib/affiliate.ts

- `* - Commission lands in the referrer's Standard or VIP payout bucket.` → `* - Commission lands in the referrer's Standard or VIP reward bucket.`
- `// 2v2: the affiliate base is the full Total Match Pot (same 2 × entry basis as 1v1).` → `// 2v2: the affiliate base is the full Total Prize Pool (same 2 × entry basis as 1v1).`
- `` ? `Paid 2v2 H2H · ${money(match.pot)} Total Match Pot · ${match.roomCode}` `` → `` ? `Paid 2v2 H2H · ${money(match.pot)} Total Prize Pool · ${match.roomCode}` ``
- `` : `Paid H2H · ${money(match.entryFee)} entry · ${money(match.pot)} pot · ${match.roomCode}`, `` → `` : `Paid H2H · ${money(match.entryFee)} entry · ${money(match.pot)} prize pool · ${match.roomCode}`, ``

### src/lib/backend.ts

- `[/DESTINATION_REQUIRED/i, 'Enter a valid payout destination.'],` → `[/DESTINATION_REQUIRED/i, 'Enter a valid withdrawal destination.'],`
- `[/ACCOUNT_LEVEL_TOO_LOW/i, 'Your account level is too low for this wager.'],` → `[/ACCOUNT_LEVEL_TOO_LOW/i, 'Your account level is too low for this match.'],`
- `[/MMR_TOO_LOW/i, 'Your MMR rating is below the minimum for this wager.'],` → `[/MMR_TOO_LOW/i, 'Your MMR rating is below the minimum for this match.'],`
- `[/PAYOUT_FROZEN|MATCH_UNDER_REVIEW/i, 'Automatic payout is frozen. This match is held for admin review.'],` → `[/PAYOUT_FROZEN|MATCH_UNDER_REVIEW/i, 'Automatic prize release is frozen. This match is held for admin review.'],`
- `game_title: String(row.game_title ?? row.game_id ?? 'Wager match'),` → `game_title: String(row.game_title ?? row.game_id ?? 'Match'),`
- `* Public /watch feed: active wagers first, then recently completed ones. Two queries keep a` → `* Public /watch feed: active matches first, then recently completed ones. Two queries keep a`

### src/lib/backendWatch.ts

- *(added)* → `import { formatNameLabel } from './terminology';`
- `* Bridges Supabase wager rows into the existing /watch card shapes so the public` → `* Bridges Supabase match rows into the existing /watch card shapes so the public`
- *(added)* → `// Legacy backend format labels such as "1v1 Wager" display as "1v1 Match".`
- `const formatLabel = row.format_name || (row.format === '2v2' ? '2v2 Wager' : '1v1 Wager');` → `const formatLabel = formatNameLabel(row.format_name, row.format === '2v2' ? '2v2 Match' : '1v1 Match');`
- `/** Live + recently completed Supabase wagers for /watch (polls while visible; realtime when signed in). */` → `/** Live + recently completed Supabase matches for /watch (polls while visible; realtime when signed in). */`

### src/lib/chat.ts

- `{ id: 'challenge', label: 'Post Match / Challenge', hint: 'Find a 1v1 opponent or post a wager challenge.' },` → `{ id: 'challenge', label: 'Post Match / Challenge', hint: 'Find a 1v1 opponent or post a match challenge.' },`

### src/lib/fees.ts

- `/** Head-to-head pot = both players' entries. */` → `/** Head-to-head prize pool = both players' entries. */`
- `` /** Platform keeps `h2hFeePct` of the pot. */ `` → `` /** Platform keeps `h2hFeePct` of the prize pool. */ ``

### src/lib/monetization.ts

- `detail: 'Cash out to PayPal or Venmo as often as you like — no extra withdrawal fees, ever.',` → `detail: 'Withdraw to PayPal or Venmo as often as you like — no extra withdrawal fees, ever.',`
- `* (not the pot), capped at the platform's H2H cut on that entry (entry × h2hFeePct).` → `* (not the prize pool), capped at the platform's H2H cut on that entry (entry × h2hFeePct).`
- `/** Commission base for a paid H2H match: the pot (both entries). */` → `/** Commission base for a paid H2H match: the prize pool (both entries). */`
- `/** Payout bucket for affiliate commissions based on the referrer's VIP status. */` → `/** Reward bucket for affiliate commissions based on the referrer's VIP status. */`

### src/lib/penalties.ts

- `` * balance as `ban_forfeiture` and blacklist gamertags, Twitch ID & payout handles. `` → `` * balance as `ban_forfeiture` and blacklist gamertags, Twitch ID & withdrawal handles. ``
- `` detail: `100% wallet balance confiscated · Available Cash ${moneyFmt(debit.fromCash)} + Play Credits ${moneyFmt(debit.fromPlay)} · gamertags, Twitch ID and payout handles blacklisted`, `` → `` detail: `100% wallet balance confiscated · Available Cash ${moneyFmt(debit.fromCash)} + Play Credits ${moneyFmt(debit.fromPlay)} · gamertags, Twitch ID and withdrawal handles blacklisted`, ``

### src/lib/rbac.ts

- `blurb: 'Resolve disputes with VOD evidence, escalate to a Manager. No payouts or settings.',` → `blurb: 'Resolve disputes with VOD evidence, escalate to a Manager. No withdrawals or settings.',`
- `blurb: 'Tournaments, standard payouts, dispute overrides and anti-cheat enforcement.',` → `blurb: 'Tournaments, standard withdrawals, dispute overrides and anti-cheat enforcement.',`
- `blurb: 'Treasury, fee engine, high-value payouts, role assignment and platform settings.',` → `blurb: 'Treasury, fee engine, high-value withdrawals, role assignment and platform settings.',`

### src/lib/settlement.ts

- `* - Winner's net payout always lands in Available Cash, even when the entry` → `* - Winner's net prize always lands in Available Cash, even when the entry`
- `// 2v2: Split Entry always splits the 90% Net Team Winnings 50/50 after the fee.` → `// 2v2: Split Entry always splits the 90% Net Team Prize 50/50 after the fee.`
- `// 2v2: 10% fee is deducted from the Total Match Pot, then the 90% Net Team` → `// 2v2: 10% fee is deducted from the Total Prize Pool, then the 90% Net Team`
- `// Winnings are paid automatically to Captain and Teammate per the locked split.` → `// Prize is paid automatically to Captain and Teammate per the locked split.`
- `// Total Match Pot is split by the locked percentages into gross shares;` → `// Total Prize Pool is split by the locked percentages into gross shares;`
- `` title: `2v2 team winnings · ${game.shortName}`, `` → `` title: `2v2 team prize · ${game.shortName}`, ``
- `` detail: `vs ${opponent?.username ?? 'Opponent'} & ${team.opponentTeammateUsername ?? 'partner'} · ${myScore}–${oppScore} · Captain ${teamSplit.captainSharePct}% share of ${money(match.pot)} Total Match Pot (${money(grossCaptain)}) paid to Available C … .teammateUsername} ${teamSplit.teammateSharePct}% share ${money(teamSplit.teammatePayout)} net paid to teammate wallet`, `` → `` detail: `vs ${opponent?.username ?? 'Opponent'} & ${team.opponentTeammateUsername ?? 'partner'} · ${myScore}–${oppScore} · Captain ${teamSplit.captainSharePct}% share of ${money(match.pot)} Total Prize Pool (${money(grossCaptain)}) paid to Available  … .teammateUsername} ${teamSplit.teammateSharePct}% share ${money(teamSplit.teammatePayout)} net paid to teammate wallet`, ``
- `` detail: `${game.name} 2v2 Total Match Pot · ${money(match.pot)} · Captain ${teamSplit.captainSharePct}% fee share ${money(captainFee)}`, `` → `` detail: `${game.name} 2v2 Total Prize Pool · ${money(match.pot)} · Captain ${teamSplit.captainSharePct}% fee share ${money(captainFee)}`, ``
- `` title: `2v2 teammate winnings · ${game.shortName}`, `` → `` title: `2v2 teammate prize · ${game.shortName}`, ``
- `` detail: `Teammate ${team.teammateUsername} · ${teamSplit.teammateSharePct}% share of ${money(match.pot)} Total Match Pot (${money(grossTeammate)}) · ${money(teamSplit.teammatePayout)} net after ${money(teammateFee)} fee share credited to teammate wallet`, `` → `` detail: `Teammate ${team.teammateUsername} · ${teamSplit.teammateSharePct}% share of ${money(match.pot)} Total Prize Pool (${money(grossTeammate)}) · ${money(teamSplit.teammatePayout)} net after ${money(teammateFee)} fee share credited to teammate wallet`, ``
- `` detail: `${game.name} 2v2 Total Match Pot · ${money(match.pot)} · Teammate ${team.teammateUsername} ${teamSplit.teammateSharePct}% fee share ${money(teammateFee)}`, `` → `` detail: `${game.name} 2v2 Total Prize Pool · ${money(match.pot)} · Teammate ${team.teammateUsername} ${teamSplit.teammateSharePct}% fee share ${money(teammateFee)}`, ``
- `// Winnings always go to withdrawable Available Cash.` → `// Prizes always go to withdrawable Available Cash.`
- `` title: `Match winnings · ${game.shortName}`, `` → `` title: `Match prize · ${game.shortName}`, ``
- `` detail: `${game.name} match pot · ${money(match.pot)}`, `` → `` detail: `${game.name} match prize pool · ${money(match.pot)}`, ``
- `// Cashback logic is unchanged; the base is the Captain's escrowed stake` → `// Cashback logic is unchanged; the base is the Captain's escrowed entry fee`

### src/lib/staffOps.ts

- `/** Validate 1–10 payout split percentages that must add up to 100%. */` → `/** Validate 1–10 prize split percentages that must add up to 100%. */`
- `cashbackBucket: 'Cashback Payout Bucket',` → `cashbackBucket: 'Cashback Reward Bucket',`
- `vipAffiliateBucket: 'VIP Affiliate Payout Bucket',` → `vipAffiliateBucket: 'VIP Affiliate Reward Bucket',`
- `standardAffiliateBucket: 'Standard Affiliate Payout Bucket',` → `standardAffiliateBucket: 'Standard Affiliate Reward Bucket',`
- `const splitResult = validatePayoutPercents(input.payoutSplit ?? DEFAULT_BRACKET_PAYOUT_SPLIT, 'Payout split');` → `const splitResult = validatePayoutPercents(input.payoutSplit ?? DEFAULT_BRACKET_PAYOUT_SPLIT, 'Prize split');`
- `` `Tournament Builder template: ${bracketTemplate.name} — ${bracketModeLabel(bracketMode)}, max ${capacity} entrants · Format card: ${formatCard} · Win-and-Advance Single-Elimination bracket · Starts automatically with all registered teams at the sched … nchronous bracket advancement · ${structureLabel} · Payout split (${split.length} paid places: ${payoutPercentLabel}).`, `` → `` `Tournament Builder template: ${bracketTemplate.name} — ${bracketModeLabel(bracketMode)}, max ${capacity} entrants · Format card: ${formatCard} · Win-and-Advance Single-Elimination bracket · Starts automatically with all registered teams at the sched … ynchronous bracket advancement · ${structureLabel} · Prize split (${split.length} paid places: ${payoutPercentLabel}).`, ``
- `` ? ` Bracket mode: ${bracketModeLabel(bracketMode)}. Format card: ${formatCard}. Team capacity: up to ${capacity} entrants; the bracket starts with every registered team at the scheduled date and time. Payout split (${split.length} paid places): ${payoutPercentLabel}.` `` → `` ? ` Bracket mode: ${bracketModeLabel(bracketMode)}. Format card: ${formatCard}. Team capacity: up to ${capacity} entrants; the bracket starts with every registered team at the scheduled date and time. Prize split (${split.length} paid places): ${payoutPercentLabel}.` ``
- `'Record every match in 720p or higher and keep your Twitch VOD until payouts settle.',` → `'Record every match in 720p or higher and keep your Twitch VOD until prizes are paid.',`
- `/* Withdrawal payout queue */` → `/* Withdrawal review queue */`
- `` return fail(`Payouts above ${money(threshold)} need Owner final approval. Send it to the Owner instead.`); `` → `` return fail(`Withdrawals above ${money(threshold)} need Owner final approval. Send it to the Owner instead.`); ``
- `` message = `${money(item.amount)} payout for ${item.playerName ?? 'player'} approved.`; `` → `` message = `${money(item.amount)} withdrawal for ${item.playerName ?? 'player'} approved.`; ``
- `` if (!highValue) return fail(`Only payouts above ${money(threshold)} go to the Owner. Approve standard requests directly.`); `` → `` if (!highValue) return fail(`Only withdrawals above ${money(threshold)} go to the Owner. Approve standard requests directly.`); ``
- `` summary = `Sent ${money(item.amount)} payout for ${item.playerName ?? 'player'} to the Owner for final approval (above ${money(threshold)}).`; `` → `` summary = `Sent ${money(item.amount)} withdrawal for ${item.playerName ?? 'player'} to the Owner for final approval (above ${money(threshold)}).`; ``
- `` message = `Payout for ${item.playerName ?? 'player'} rejected.${item.playerId === db.profile.id ? ` ${money(item.amount)} returned to Available Balance.` : ''}`; `` → `` message = `Withdrawal for ${item.playerName ?? 'player'} rejected.${item.playerId === db.profile.id ? ` ${money(item.amount)} returned to Available Balance.` : ''}`; ``
- `if (highValue && !can(role, 'payouts.high_value')) return fail('Only the Owner can release high-dollar payouts.');` → `if (highValue && !can(role, 'payouts.high_value')) return fail('Only the Owner can release high-dollar withdrawals.');`
- `` summary = `Marked ${money(item.net)} payout to ${item.playerName ?? 'player'} as paid.`; `` → `` summary = `Marked ${money(item.net)} withdrawal to ${item.playerName ?? 'player'} as paid.`; ``
- `` message = `Payout to ${item.playerName ?? 'player'} marked as paid.`; `` → `` message = `Withdrawal to ${item.playerName ?? 'player'} marked as paid.`; ``
- `// Same settlement engine as the player flow: winnings to Available Cash and` → `// Same settlement engine as the player flow: prizes to Available Cash and`
- `` detail: `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Pot ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${teamNote} · resolved by ${actorName}`, `` → `` detail: `${game.shortName} · ${match.roomCode}${match.team ? ` · 2v2 Total Prize Pool ${money(match.team.totalPot)}` : ''} · ${splitSentence(spend, refund)}${teamNote} · resolved by ${actorName}`, ``
- `? ' Payout and Skill Rating updated.'` → `? ' Prize and Skill Rating updated.'`
- `/** Owner-only: edit the W-9 reporting threshold and payout API fee used by Treasury. */` → `/** Owner-only: edit the W-9 reporting threshold and withdrawal API fee used by Treasury. */`
- `return fail('Payout API fee must be between $0.00 and $5.00 per payout.');` → `return fail('Withdrawal API fee must be between $0.00 and $5.00 per withdrawal.');`
- `` changed.push(`Payout API fee ${money(before.payoutApiFee)} → ${money(apiFee)} per payout`); `` → `` changed.push(`Withdrawal API fee ${money(before.payoutApiFee)} → ${money(apiFee)} per withdrawal`); ``

### src/lib/stateCompliance.ts

- `label: 'Dynamic-Pot Paid Tournaments',` → `label: 'Dynamic Prize Pool Tournaments',`

### src/lib/streamSandbox.ts

- `* Owner-only AI Stream Sandbox: pure rules, scoring, anti-cheat gates and payout math.` → `* Owner-only AI Stream Sandbox: pure rules, scoring, anti-cheat gates and prize math.`
- `* Nothing in this file touches wallets, real matches, escrow or payouts. Every` → `* Nothing in this file touches wallets, real matches, escrow or prize payments. Every`
- `description: 'Fail simulates stream.offline and locks scoring, AI ticks and payouts.',` → `description: 'Fail simulates stream.offline and locks scoring, AI ticks and prize releases.',`
- `failDetail: 'Scoring, AI simulation and payouts are frozen until the stream is online again.',` → `failDetail: 'Scoring, AI simulation and prize releases are frozen until the stream is online again.',`
- `/** Wager per player, in USD. */` → `/** Entry fee per player, in USD. */`
- `/** Reset scores, placements, winner, clock, phase and sim schedule for a ruleset change; keep checks and RNG seed. */` → `/** Reset scores, placements, winner, clock, phase and sim schedule for a ruleset change; keep checks and simulation seed. */`
- `/* Scoring, formulas and payout math */` → `/* Scoring, formulas and prize math */`
- `/** Each side's stake; the /watch scoreboard shows this as "Wager". */` → `/** Each side's entry total; the /watch scoreboard shows this as "Entry Fee". */`
- `* Sandbox payout math:` → `* Sandbox prize math:`
- `* - Solo (1v1): 2 players × per-player wager = pot.` → `* - Solo (1v1): 2 players × per-player entry fee = prize pool.`
- `* - Team format cards (team size 2–5 from the builder): 2 sides × team size × per-player wager = pot;` → `* - Team format cards (team size 2–5 from the builder): 2 sides × team size × per-player entry fee = prize pool;`
- `* the winning side splits the net payout.` → `* the winning side splits the net prize.`
- `* Fee is always taken from the Total Pot.` → `* Fee is always taken from the Total Prize Pool.`
- `` title: `Final payout split · ${slotLabel(winner)} wins`, `` → `` title: `Final prize split · ${slotLabel(winner)} wins`, ``
- `` detail: `Total Pot ${money(payout.totalPot)} · ${payout.feePct}% Platform Fee Retained ${money(payout.feeAmount)} · Net Winner Payout ${money(payout.netWinnerPayout)}${teammateNote}. Sandbox only — no real funds move.`, `` → `` detail: `Total Prize Pool ${money(payout.totalPot)} · ${payout.feePct}% Platform Fee Retained ${money(payout.feeAmount)} · Net Winner Prize ${money(payout.netWinnerPayout)}${teammateNote}. Sandbox only — no real funds move.`, ``
- `` detail: `${slotLabel(winner)} reached the win condition, but the payout is held while these anti-cheat checks fail: ${labels}. Pass all checks to release the automatic Winner Banner.`, `` → `` detail: `${slotLabel(winner)} reached the win condition, but the prize is held while these anti-cheat checks fail: ${labels}. Pass all checks to release the automatic Winner Banner.`, ``
- `* Clearing the last flag releases a held win with its payout split.` → `* Clearing the last flag releases a held win with its prize split.`
- `detail: 'The result and payout are held until the stream is online again and every check passes.',` → `detail: 'The result and prize are held until the stream is online again and every check passes.',`
- `` detail: `${slotLabel(held)}'s win and payout are held until every anti-cheat check passes.`, `` → `` detail: `${slotLabel(held)}'s win and prize are held until every anti-cheat check passes.`, ``

### src/lib/teamMatch.ts

- `/** Selected $200 Total Match Pot tier is available for 2v2 team matches. */` → `/** Selected $200 Total Prize Pool tier is available for 2v2 team matches. */`
- `/** Entry/pot tiers for a format. 2v2 adds the $200 Total Match Pot tier. */` → `/** Entry / prize-pool tiers for a format. 2v2 adds the $200 Total Prize Pool tier. */`
- `/** Each side's Team Entry = 50% of the Total Match Pot. */` → `/** Each side's Team Entry = 50% of the Total Prize Pool. */`
- `/** Each player's share = 25% of the Total Match Pot. */` → `/** Each player's share = 25% of the Total Prize Pool. */`
- `/** 90% Net Team Winnings after the existing platform fee. */` → `/** 90% Net Team Prize after the existing platform fee. */`
- `/** Total Match Pot math. Fee always uses the existing platform h2hFeePct setting. */` → `/** Total Prize Pool math. Fee always uses the existing platform h2hFeePct setting. */`
- `/** Split Entry always splits Net Team Winnings 50/50 after the platform fee. */` → `/** Split Entry always splits Net Team Prize 50/50 after the platform fee. */`
- `* Teammate payout percentage the rules allow for a payment mode:` → `* Teammate prize percentage the rules allow for a payment mode:`
- `* Split the 90% Net Team Winnings (pot minus the platform fee) by the locked Captain % / Teammate %.` → `* Split the 90% Net Team Prize (prize pool minus the platform fee) by the locked Captain % / Teammate %.`
- `/** Locked payout split for a 2v2 team record. Split Entry is always 50/50 of the net. */` → `/** Locked prize split for a 2v2 team record. Split Entry is always 50/50 of the net. */`
- `* Recompute the stored payout split on an unsettled 2v2 match so a Split Entry record can` → `* Recompute the stored prize split on an unsettled 2v2 match so a Split Entry record can`
- `* never show or pay anything other than 50/50 of Net Team Winnings after the platform fee.` → `* never show or pay anything other than 50/50 of Net Team Prize after the platform fee.`
- `/* Shared entry breakdown + payout copy (2v2 H2H + Team Tournaments) */` → `/* Shared entry breakdown + prize copy (2v2 H2H + Team Tournaments) */`
- `/** Platform fee taken from the total pot. */` → `/** Platform fee taken from the total prize pool. */`
- `/** Net amount after the platform fee (Net Team Winnings for H2H, Net Prize Pool for tournaments). */` → `/** Net amount after the platform fee (Net Team Prize for H2H, Net Prize Pool for tournaments). */`
- `` ? `50% of the ${money(p.totalPot)} total pot` `` → `` ? `50% of the ${money(p.totalPot)} total prize pool` ``
- `` : `1 of ${p.teams} team ${p.teams === 1 ? 'entry' : 'entries'} in the ${money(p.totalPot)} total pot`; `` → `` : `1 of ${p.teams} team ${p.teams === 1 ? 'entry' : 'entries'} in the ${money(p.totalPot)} total prize pool`; ``
- `// 2v2 H2H: each player pays 25% of the 2-team total pot. Tournament: each player pays half of the team entry.` → `// 2v2 H2H: each player pays 25% of the 2-team total prize pool. Tournament: each player pays half of the team entry.`
- `` ? `25% of the ${money(p.totalPot)} total pot` `` → `` ? `25% of the ${money(p.totalPot)} total prize pool` ``
- `` ? `The ${money(p.net)} net winnings are shared by the accepted payout split.` `` → `` ? `The ${money(p.net)} net prize is shared by the accepted prize split.` ``
- `` return `Free Entry: There is no team entry fee. Pick your teammate and set their custom payout percentage below. Your teammate must accept their payout split terms before the ${finalize} is finalized. ${poolLine}`; `` → `` return `Free Entry: There is no team entry fee. Pick your teammate and set their custom prize percentage below. Your teammate must accept their prize split terms before the ${finalize} is finalized. ${poolLine}`; ``
- `` ? `the ${money(p.net)} net winnings will be distributed according to your custom split.` `` → `` ? `the ${money(p.net)} net prize will be distributed according to your custom split.` ``
- `` return `Full Team Entry: You cover the entire ${money(p.teamEntry)} team entry (${breakdownTeamEntryContext(p)}). Pick your teammate and set their custom payout percentage below. Your teammate must accept their payout split terms before the ${finalize} is finalized. After the ${p.feeLabel} platform fee (${money(p.fee)}), ${splitLine}`; `` → `` return `Full Team Entry: You cover the entire ${money(p.teamEntry)} team entry (${breakdownTeamEntryContext(p)}). Pick your teammate and set their custom prize percentage below. Your teammate must accept their prize split terms before the ${finalize} is finalized. After the ${p.feeLabel} platform fee (${money(p.fee)}), ${splitLine}`; ``
- `` ? `the ${money(p.net)} net winnings are automatically split 50/50 (${splitHalfPhrase(p.net)}).` `` → `` ? `the ${money(p.net)} net prize is automatically split 50/50 (${splitHalfPhrase(p.net)}).` ``
- `` return `${base}the ${money(p.net)} net winnings are automatically split 50/50 (${splitHalfPhrase(p.net)}).`; `` → `` return `${base}the ${money(p.net)} net prize is automatically split 50/50 (${splitHalfPhrase(p.net)}).`; ``
- `` ? `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net winnings are shared by the accepted payout split — your ${args.teammateSharePct}% share is ${money(args.teammatePayout)} if your team wins.` `` → `` ? `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net prize is shared by the accepted prize split — your ${args.teammateSharePct}% share is ${money(args.teammatePayout)} if your team wins.` ``
- `` : `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net prize pool${args.paidPlaces > 1 ? ` is paid to the top ${args.paidPlaces} teams` : ''}. If your team wins 1st place, the ${money(args.championPrize)} champion … e is ${money(args.teammatePayout)}.${args.championPrize > 0 ? ' Any prize your team wins is split the same way.' : ''}`; `` → `` : `After the ${args.feeLabel} platform fee (${money(args.fee)}), the ${money(args.net)} net prize pool${args.paidPlaces > 1 ? ` is paid to the top ${args.paidPlaces} teams` : ''}. If your team wins 1st place, the ${money(args.championPrize)} champion … e is ${money(args.teammatePayout)}.${args.championPrize > 0 ? ' Any prize your team wins is split the same way.' : ''}`; ``
- `` return `Full Team Entry: ${entryLine} ${netLine} Accept the payout split terms below before the ${finalize} is finalized.`; `` → `` return `Full Team Entry: ${entryLine} ${netLine} Accept the prize split terms below before the ${finalize} is finalized.`; ``
- `` return `You will receive ${args.sharePct}% (${money(args.amount)}) of the team's net winnings if you win${args.scope === 'tournament' ? ' the tournament' : ''}; your teammate is covering 100% of the entry fee.`; `` → `` return `You will receive ${args.sharePct}% (${money(args.amount)}) of the team's net prize if you win${args.scope === 'tournament' ? ' the tournament' : ''}; your teammate is covering 100% of the entry fee.`; ``
- `` detail: `${gameLabel} · ${match.format} · ${reasonLine} · Total Pot ${money(team.totalPot)} · ${money(refund)} refunded 100% (${splitSentence(split, refund)}) · $0 platform fee`, `` → `` detail: `${gameLabel} · ${match.format} · ${reasonLine} · Total Prize Pool ${money(team.totalPot)} · ${money(refund)} refunded 100% (${splitSentence(split, refund)}) · $0 platform fee`, ``

### src/lib/tournamentDuo.ts

- `/** Teammate share of the team's net winnings for a duo invite (locked 50% for Split Entry). */` → `/** Teammate share of the team's net prize for a duo invite (locked 50% for Split Entry). */`
- `* Projected Team Tournament entry breakdown. The total pot scales with the number` → `* Projected Team Tournament entry breakdown. The total prize pool scales with the number`
- `* 1st-place payout (the team's net winnings if it wins the event).` → `* 1st-place prize (the team's net prize if it wins the event).`
- `* Split a locked duo's tournament prize by the payout terms accepted at entry:` → `* Split a locked duo's tournament prize by the prize terms accepted at entry:`
- `* partner never accepted the payout split terms.` → `* partner never accepted the prize split terms.`

### src/lib/tournamentEngine.ts

- `* Ordered finishers for bracket payouts (up to 10). Champion and runner-up come from` → `* Ordered finishers for bracket prizes (up to 10). Champion and runner-up come from`

### src/lib/tournamentRules.ts

- `/** Default payout percentages for 1–10 paid places (each row sums to 100). */` → `/** Default prize percentages for 1–10 paid places (each row sums to 100). */`
- `/** Default bracket payout split for 3 paid places (1st, 2nd, 3rd). */` → `/** Default bracket prize split for 3 paid places (1st, 2nd, 3rd). */`

### src/lib/treasury.ts

- `// Includes pending_teammate Captain escrow and 2v2 Total Match Pot escrow.` → `// Includes pending_teammate Captain escrow and 2v2 Total Prize Pool escrow.`
- `// - Payout API fees ($0.25/payout) on completed payouts this month.` → `// - Withdrawal API fees ($0.25/withdrawal) on completed withdrawals this month.`
- `* Net Winnings = Total Cash Payouts − Total Cash Entry Fees, plus affiliate commissions.` → `* Net Prizes = Total Cash Prizes − Total Cash Entry Fees, plus affiliate commissions.`
- `` return `W-9 Required: ${row.username} reached the ${formatUsd(row.threshold)} annual reporting threshold (Net Winnings ${formatUsd( `` → `` return `W-9 Required: ${row.username} reached the ${formatUsd(row.threshold)} annual reporting threshold (Net Prizes ${formatUsd( ``
- `'Payout API Fees',` → `'Withdrawal API Fees',`
- `'Payout API Fee Count',` → `'Withdrawal API Fee Count',`
- `'Affiliate/Cashback/Payout Deductions',` → `'Affiliate/Cashback/Withdrawal Deductions',`
- `'Total Cash Payouts',` → `'Total Cash Prizes',`
- `'1099-MISC Net Winnings',` → `'1099-MISC Net Prizes',`

### src/lib/watch.ts

- `/** Catalog game preselected when the viewer taps "Challenge / Start Wager". */` → `/** Catalog game preselected when the viewer taps "Challenge / Start Match". */`
- `/** Wager rule shown in the scoreboard, e.g. "First to 15 Kills". */` → `/** Match rule shown in the scoreboard, e.g. "First to 15 Kills". */`
- `/** Wager each player staked; the pot is 2× this amount and the existing H2H fee applies. */` → `/** Entry fee each player pays; the prize pool is 2× this amount and the existing H2H fee applies. */`
- `/** 'supabase' = real wager row from the backend (scores come from the match record, no simulation). */` → `/** 'supabase' = real match row from the backend (scores come from the match record, no simulation). */`
- `/* Wager math (same 10% H2H fee the rest of the arena uses) */` → `/* Entry-fee math (same 10% H2H fee the rest of the arena uses) */`
- `/** Total pot = both players' stakes. */` → `/** Total prize pool = both players' entry fees. */`
- `/** Net payout the winner takes after the platform H2H fee. */` → `/** Net prize the winner takes after the platform H2H fee. */`
- `/** Public feed endpoint for one wager (sanitized spectator view). */` → `/** Public feed endpoint for one match (sanitized spectator view). */`

### src/types.ts

- `/** Wallet owner for team ledger rows (2v2 teammate payouts are excluded from the demo user's personal totals). */` → `/** Wallet owner for team ledger rows (2v2 teammate prizes are excluded from the demo user's personal totals). */`
- `/** 2v2 team challenge: Total Match Pot (selected wager = total pot). */` → `/** 2v2 team challenge: Total Prize Pool (selected tier = total prize pool). */`
- `/** 2v2 team challenge: per-player entry share (25% of the pot). */` → `/** 2v2 team challenge: per-player entry share (25% of the prize pool). */`
- `/** How a 2v2 team funds its Team Entry (50% of the Total Match Pot). */` → `/** How a 2v2 team funds its Team Entry (50% of the Total Prize Pool). */`
- `* 2v2 team escrow + payout data stored on the match record.` → `* 2v2 team escrow + prize data stored on the match record.`
- `* Total Match Pot = selected wager amount. Team Entry = 50% of pot per side.` → `* Total Prize Pool = selected entry tier. Team Entry = 50% of the prize pool per side.`
- `* Per-Player Entry Share = 25% of pot. Platform fee is the existing h2hFeePct.` → `* Per-Player Entry Share = 25% of the prize pool. Platform fee is the existing h2hFeePct.`
- `/** Locked payout split of Net Team Winnings (pot minus platform fee). Split Entry is always 50/50; Captain Covers stores 0–50% teammate share. */` → `/** Locked prize split of Net Team Prize (prize pool minus platform fee). Split Entry is always 50/50; Captain Covers stores 0–50% teammate share. */`
- `/** Locked exact dollar payouts after the platform fee (Captain % / Teammate %). */` → `/** Locked exact dollar prizes after the platform fee (Captain % / Teammate %). */`
- `/** Set when the teammate explicitly accepts Single Payer payout split terms (captain covers). */` → `/** Set when the teammate explicitly accepts Single Payer prize split terms (captain covers). */`
- `/** 2v2 team match escrow, teammate invite and locked payout split. */` → `/** 2v2 team match escrow, teammate invite and locked prize split. */`
- `/** Locked teammate share of the team's net winnings (50 for Split Entry; 0–50 custom for Single Payer). */` → `/** Locked teammate share of the team's net prize (50 for Split Entry; 0–50 custom for Single Payer). */`
- `/** Locked captain share of the team's net winnings (the remainder). */` → `/** Locked captain share of the team's net prize (the remainder). */`
- `/** Set when the partner accepted the payout split terms before the spot locked. */` → `/** Set when the partner accepted the prize split terms before the spot locked. */`
- `/** Teammate share of the team's net winnings: locked 50% for Split Entry, custom 0–50% for Single Payer. */` → `/** Teammate share of the team's net prize: locked 50% for Split Entry, custom 0–50% for Single Payer. */`
- `/** Set when the partner accepts the payout split terms. */` → `/** Set when the partner accepts the prize split terms. */`
- `/** Locked 2v2 duo split of a team's tournament prize (accepted payout terms at entry). */` → `/** Locked 2v2 duo split of a team's tournament prize (accepted prize terms at entry). */`
- `/** Dynamic-Pot Paid Tournaments (pool = entrants × entry fee × (1 − fee)). */` → `/** Dynamic Prize Pool Tournaments (pool = entrants × entry fee × (1 − fee)). */`
- `/** Match Creation Modal payload for a 2v2 team match (Total Match Pot math). */` → `/** Match Creation Modal payload for a 2v2 team match (Total Prize Pool math). */`
- `/** Selected Match Wager Amount = Total Match Pot. */` → `/** Selected Match Tier = Total Prize Pool. */`
- `/** Mode B only: 0–50% of Net Team Winnings. Ignored in Split Entry, which always splits 50/50 after the platform fee. */` → `/** Mode B only: 0–50% of Net Team Prize. Ignored in Split Entry, which always splits 50/50 after the platform fee. */`
- `/** Payout split in percentages for 1–10 paid places (sums to 100). */` → `/** Prize split in percentages for 1–10 paid places (sums to 100). */`
- `/** Entry fee (tournament) or pot (H2H) the 2% is calculated on. */` → `/** Entry fee (tournament) or prize pool (H2H) the 2% is calculated on. */`
- `/** Payout API fee charged per payout (default $0.25). */` → `/** Withdrawal API fee charged per withdrawal (default $0.25). */`

---

## Frontend — Styles (comments only, `src/styles/`)

### src/styles/admin.css

- `/* ---------- Payouts ---------- */` → `/* ---------- Withdrawals ---------- */`

### src/styles/backend.css

- `Auth modal, header account control, Online Wagers panel, live match room,` → `Auth modal, header account control, Online Matches panel, live match room,`

### src/styles/h2h-setup.css

- `/* ---------- Entry + payout summary ---------- */` → `/* ---------- Entry + prize summary ---------- */`
- `/* Feed cards sit in the narrower right column: let stake labels wrap instead of clipping. */` → `/* Feed cards sit in the narrower right column: let entry-fee labels wrap instead of clipping. */`

### src/styles/stream-sandbox.css

- `/* ---------- Formula + payout math ---------- */` → `/* ---------- Formula + prize math ---------- */`

### src/styles/team-match.css

- `/* 2v2 Total Match Pot · Match Creation Modal · Teammate Invite Card */` → `/* 2v2 Total Prize Pool · Match Creation Modal · Teammate Invite Card */`
- `/* 2v2 adds the $200 pot tier: let the pill row grow to a second line instead of overflowing. */` → `/* 2v2 adds the $200 prize-pool tier: let the pill row grow to a second line instead of overflowing. */`
- `/* Shared full-width entry breakdown card + payout terms acceptance */` → `/* Shared full-width entry breakdown card + prize split acceptance */`
- `/* Payment & payout split */` → `/* Payment & prize split */`

---

## Backend — Edge Functions (`supabase/functions/`)

### supabase/functions/_shared/twitchWebhook.ts

- `// - holds the match (status = 'disputed') so automatic payout is frozen` → `// - holds the match (status = 'disputed') so automatic prize release is frozen`
- `` detail: `Twitch EventSub stream.offline: ${broadcasterLogin} went offline mid-match at ${offlineAt}. Automatic payout is frozen until staff reviews the VOD.`, `` → `` detail: `Twitch EventSub stream.offline: ${broadcasterLogin} went offline mid-match at ${offlineAt}. Automatic prize release is frozen until staff reviews the VOD.`, ``
- `` ? `${priorReason}\n${note}. Automatic payout is frozen for admin review.` `` → `` ? `${priorReason}\n${note}. Automatic prize release is frozen for admin review.` ``
- `` : `${note}. Automatic payout is frozen for admin review.`; `` → `` : `${note}. Automatic prize release is frozen for admin review.`; ``
- `` const disputeReason = priorReason || `${note}. Automatic payout is frozen for admin review.`; `` → `` const disputeReason = priorReason || `${note}. Automatic prize release is frozen for admin review.`; ``
- `` body: `${note}. Match held for admin review — automatic payout is frozen.`, `` → `` body: `${note}. Match held for admin review — automatic prize release is frozen.`, ``

### supabase/functions/_shared/verifyLiveReady.ts

- `// \"Ready\" live guard for a locked wager (POST /functions/v1/verify-live-ready, body { match_id }):` → `// \"Ready\" live guard for a locked match (POST /functions/v1/verify-live-ready, body { match_id }):`
- `message: match.status === 'open' ? 'This wager has no opponent yet.' : 'This match cannot be readied right now.',` → `message: match.status === 'open' ? 'This match has no opponent yet.' : 'This match cannot be readied right now.',`

### supabase/functions/admin-monetization/index.ts

- `cashback_bucket: 'Cashback Payout Bucket',` → `cashback_bucket: 'Cashback Reward Bucket',`
- `vip_affiliate_bucket: 'VIP Affiliate Payout Bucket',` → `vip_affiliate_bucket: 'VIP Affiliate Reward Bucket',`
- `standard_affiliate_bucket: 'Standard Affiliate Payout Bucket',` → `standard_affiliate_bucket: 'Standard Affiliate Reward Bucket',`

### supabase/functions/admin-state-compliance/index.ts

- `{ key: 'dynamic_paid_tournaments', camel: 'dynamicPaidTournaments', label: 'Dynamic-Pot Paid Tournaments' },` → `{ key: 'dynamic_paid_tournaments', camel: 'dynamicPaidTournaments', label: 'Dynamic Prize Pool Tournaments' },`

### supabase/functions/admin-tournaments/index.ts

- `// prize structure and payout split).` → `// prize structure and prize split).`
- `// Payout split: templates store percentages (50/30/20); tournaments store fractions (0.5/0.3/0.2).` → `// Prize split: templates store percentages (50/30/20); tournaments store fractions (0.5/0.3/0.2).`
- `else if (Math.abs(total - 1) > 0.001) return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Payout split must total 100%.' }, 400);` → `else if (Math.abs(total - 1) > 0.001) return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Prize split must total 100%.' }, 400);`
- `return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Payout split must contain 1–10 numeric places.' }, 400);` → `return json({ error: 'INVALID_PRIZE_SPLIT', rule: 'Prize split must contain 1–10 numeric places.' }, 400);`

### supabase/functions/admin-withdrawals/index.ts

- `// GET/PATCH /functions/v1/admin-withdrawals — Manager + Owner payout queue.` → `// GET/PATCH /functions/v1/admin-withdrawals — Manager + Owner withdrawal queue.`
- `// which enforces: Manager approves <= threshold; payouts > threshold need Owner final approval.` → `// which enforces: Manager approves <= threshold; withdrawals > threshold need Owner final approval.`

### supabase/functions/geo-check/index.ts

- `` : `Dynamic-pot paid tournaments are currently restricted in ${stateName}.`; `` → `` : `Dynamic prize pool tournaments are currently restricted in ${stateName}.`; ``

### supabase/functions/verify-live-ready/index.ts

- `// "Ready" live guard for a locked wager. See ../_shared/verifyLiveReady.ts for the` → `// "Ready" live guard for a locked match. See ../_shared/verifyLiveReady.ts for the`

---

## Backend — Database migrations, seed & guide (`supabase/migrations/`, `supabase/seed.sql`, `supabase/README.md`)

### supabase/README.md

- `│ ├── 20261221000003_rpc.sql # wallet, payouts, disputes, KYC` → `│ ├── 20261221000003_rpc.sql # wallet, withdrawals, disputes, KYC`
- `│ ├── 20261222000006_region_restricted_hard_block.sql # hard site-wide block for 14 restricted states + VPN; Treasury settings, W-9 records, W-9 payout gate` → `│ ├── 20261222000006_region_restricted_hard_block.sql # hard site-wide block for 14 restricted states + VPN; Treasury settings, W-9 records, W-9 withdrawal gate`
- `├── admin-withdrawals/ # Manager+Owner: payout queue (> $250 needs Owner)` → `├── admin-withdrawals/ # Manager+Owner: withdrawal queue (> $250 needs Owner)`
- `` staff-only `match_twitch_review` view, and the live-check/payout-freeze guards. `` → `` staff-only `match_twitch_review` view, and the live-check/prize-freeze guards. ``
- `identity with Twitch Helix and saves the locked Twitch ID → in a locked wager either captain` → `identity with Twitch Helix and saves the locked Twitch ID → in a locked match either captain`
- `` holds the match (`status='disputed'`) so automatic payout is frozen, opens a staff dispute case `` → `` holds the match (`status='disputed'`) so automatic prize release is frozen, opens a staff dispute case ``
- `` | Payout queue (`payouts.review`) | — | — | — | ✅ (≤ threshold) | ✅ | `` → `` | Withdrawal queue (`payouts.review`) | — | — | — | ✅ (≤ threshold) | ✅ | ``
- `` | High-dollar payouts (`payouts.high_value`, > threshold) | — | — | — | — | ✅ | `` → `` | High-dollar withdrawals (`payouts.high_value`, > threshold) | — | — | — | — | ✅ | ``
- `Platform Fee immediately recalculates every pool and payout breakdown.` → `Platform Fee immediately recalculates every pool and prize breakdown.`
- `` | `settle_h2h_match(match_id, winner_id)` | Service role / backend | Winner payout → Available Cash, platform-fee ledger row, VIP cashback for both players on paid entries, and automatic affiliate commissions for referred players once the paid match score is final | `` → `` | `settle_h2h_match(match_id, winner_id)` | Service role / backend | Winner prize → Available Cash, platform-fee ledger row, VIP cashback for both players on paid entries, and automatic affiliate commissions for referred players once the paid match score is final | ``
- `` | Internal: `grant_vip_cashback(...)`, `pay_affiliate_commission(...)`, `affiliate_unlocked(...)`, `affiliate_bucket_for(...)`, `free_withdrawal_allowance(...)`, `is_vip_active(...)` | RPCs / service role | **VIP cashback (fixed in 0011):** `grant_vi … er earn commission. Unlock = active VIP Pass subscription (instant) OR 10 paid H2H matches OR 1 paid tournament entry. | `` → `` | Internal: `grant_vip_cashback(...)`, `pay_affiliate_commission(...)`, `affiliate_unlocked(...)`, `affiliate_bucket_for(...)`, `free_withdrawal_allowance(...)`, `is_vip_active(...)` | RPCs / service role | **VIP cashback (fixed in 0011):** `grant_vi … er earn commission. Unlock = active VIP Pass subscription (instant) OR 10 paid H2H matches OR 1 paid tournament entry. | ``
- `` | `apply_false_report_strike(user, match?, dispute?, tournament?, reference?, reason, actor?, role?)` | Service role (`admin-match-rules`, trusted settlement code) | Reads the live `strike_tiers` ladder, uses the player's strike count to pick the tie … `ban_blacklist` (linked gamertags, Twitch ID, withdrawal payout handles). Idempotent per `(kind, user_id, reference)`. | `` → `` | `apply_false_report_strike(user, match?, dispute?, tournament?, reference?, reason, actor?, role?)` | Service role (`admin-match-rules`, trusted settlement code) | Reads the live `strike_tiers` ladder, uses the player's strike count to pick the tie … kes` + `ban_blacklist` (linked gamertags, Twitch ID, withdrawal handles). Idempotent per `(kind, user_id, reference)`. | ``
- `` - `tournament_templates` stores Tournament Builder bracket templates: game, bracket mode, format card, max team capacity, prize structure (`dynamic|guaranteed`), top-place payout split and active visibility. `admin-tournaments` creates events from th … imum 2; fewer than 2 auto-cancels with a 100% refund of any paid entry), and guaranteed templates force free `$0` entry. `` → `` - `tournament_templates` stores Tournament Builder bracket templates: game, bracket mode, format card, max team capacity, prize structure (`dynamic|guaranteed`), top-place prize split and active visibility. `admin-tournaments` creates events from the … imum 2; fewer than 2 auto-cancels with a 100% refund of any paid entry), and guaranteed templates force free `$0` entry. ``
- `` ## Region Restricted hard block, Treasury & W-9 payout gate (`20261222000006_region_restricted_hard_block.sql`) `` → `` ## Region Restricted hard block, Treasury & W-9 withdrawal gate (`20261222000006_region_restricted_hard_block.sql`) ``
- `` - `post_lfg_card(...)` validates the post type, input, wager tier and target; challenges must use an `` → `` - `post_lfg_card(...)` validates the post type, input, entry tier and target; challenges must use an ``
- `` active `h2h_formats` row for that game. Paid wager cards also run `assert_paid_action_allowed` for the `` → `` active `h2h_formats` row for that game. Paid match cards also run `assert_paid_action_allowed` for the ``
- `` creator. `accept_lfg_challenge(message_id)` creates a real H2H match and enforces the paid-wager `` → `` creator. `accept_lfg_challenge(message_id)` creates a real H2H match and enforces the paid-match ``
- `` | `twitch-eventsub-webhook` | POST | Public webhook (`verify_jwt=false`): HMAC check + 10-minute replay window, challenge echo, `stream.offline` during an active match → `p1_/p2_disconnected_at`, `dispute_status='flagged_disconnect'`, system note in  … dempotency anchor so Twitch retries finish partial failures; VOD generation runs after the 204 with background retries | `` → `` | `twitch-eventsub-webhook` | POST | Public webhook (`verify_jwt=false`): HMAC check + 10-minute replay window, challenge echo, `stream.offline` during an active match → `p1_/p2_disconnected_at`, `dispute_status='flagged_disconnect'`, system note in  … dempotency anchor so Twitch retries finish partial failures; VOD generation runs after the 204 with background retries | ``
- `` leaves them empty, requires the match to still be `disputed`, keys payout/refund/fee ledger `` → `` leaves them empty, requires the match to still be `disputed`, keys prize payment/refund/fee ledger ``
- `- The stub functions intentionally omit rate limiting, CAPTCHA/step-up auth on high-value payouts` → `- The stub functions intentionally omit rate limiting, CAPTCHA/step-up auth on high-value withdrawals`

### supabase/migrations/20261221000003_rpc.sql

- `-- VANTA Skill Arena — 0003 RPCs: scoring engine, wallet, payouts, disputes, KYC` → `-- VANTA Skill Arena — 0003 RPCs: scoring engine, wallet, withdrawals, disputes, KYC`
- `raise exception 'OWNER_APPROVAL_REQUIRED: payouts above threshold need Owner final approval';` → `raise exception 'OWNER_APPROVAL_REQUIRED: withdrawals above threshold need Owner final approval';`
- `raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar payouts';` → `raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar withdrawals';`
- `'Dispute award · prize payout', trim(p_reason),` → `'Dispute award · prize payment', trim(p_reason),`

### supabase/migrations/20261221000004_monetization_schema.sql

- `'detail', 'Cash out to PayPal or Venmo as often as you like — no extra withdrawal fees, ever.', 'enabled', true),` → `'detail', 'Withdraw to PayPal or Venmo as often as you like — no extra withdrawal fees, ever.', 'enabled', true),`

### supabase/migrations/20261221000005_monetization_rpc.sql

- `-- H2H: base = pot (2 x entry), cut = pot x h2h_fee_pct` → `-- H2H: base = prize pool (2 x entry), cut = prize pool x h2h_fee_pct`
- `-- H2H: p_base = pot (2 x entry fee)` → `-- H2H: p_base = prize pool (2 x entry fee)`
- `-- Winner payout -> Available Cash (even if the entry was paid with Play Credits).` → `-- Winner prize -> Available Cash (even if the entry was paid with Play Credits).`
- `'Match winnings · ' || v_match.format_name, 'Paid to Available Cash',` → `'Match prize · ' || v_match.format_name, 'Paid to Available Cash',`

### supabase/migrations/20261221000006_match_rules_schema.sql

- `-- ban_blacklist: linked gamertags, Twitch ID & payout handles of banned users` → `-- ban_blacklist: linked gamertags, Twitch ID & withdrawal handles of banned users`

### supabase/migrations/20261221000007_match_rules_rpc.sql

- `-- gamertags, Twitch ID and payout handles are blacklisted.` → `-- gamertags, Twitch ID and withdrawal handles are blacklisted.`
- `-- at least one evidence file. Awards the win/payout via settle_h2h_match,` → `-- at least one evidence file. Awards the win and prize via settle_h2h_match,`
- `-- Prize payout + Skill Rating settlement for the waiting player.` → `-- Prize payment + Skill Rating settlement for the waiting player.`

### supabase/migrations/20261221000008_match_rules_backend_parity.sql

- `-- (award the win, settle the pot, then run apply_false_report_strike on` → `-- (award the win, settle the prize pool, then run apply_false_report_strike on`
- `'Dispute award · prize payout', trim(p_reason),` → `'Dispute award · prize payment', trim(p_reason),`

### supabase/migrations/20261221000009_async_tournament_clocks.sql

- `-- payout / clock / bracket state columns.` → `-- prize / clock / bracket state columns.`
- `-- 3) Tournaments: clock snapshots, async bracket state, awards & payouts` → `-- 3) Tournaments: clock snapshots, async bracket state, awards & prizes`

### supabase/migrations/20261221000010_state_permissions_fixed_pools_geo.sql

- `-- => Paid H2H OFF, Dynamic-Pot Paid OFF, Guaranteed Fixed-Prize Paid OFF, Free ($0) ON.` → `-- => Paid H2H OFF, Dynamic Prize Pool Paid OFF, Guaranteed Fixed-Prize Paid OFF, Free ($0) ON.`

### supabase/migrations/20261221000011_h2h_game_format_catalog_cashback.sql

- `-- h2h_fee_pct), so the platform always retains 8% net. The pot is no` → `-- h2h_fee_pct), so the platform always retains 8% net. The prize pool is no`
- `-- H2H: base = player's own entry fee (NOT the pot)` → `-- H2H: base = player's own entry fee (NOT the prize pool)`
- `-- Fixed formula: cashback is 2% of the player's own entry fee, never the pot.` → `-- Fixed formula: cashback is 2% of the player's own entry fee, never the prize pool.`
- `('nba2k27__park', 'nba2k27', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Ante-Up', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Ante-Up. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch' … N / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k27__park', 'nba2k27', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Pro-Am', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Pro-Am. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch',  … N / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`
- `('nba2k26__park', 'nba2k26', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Ante-Up', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Ante-Up. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch' … N / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k26__park', 'nba2k26', 'Park', 'PARK', array['MyCAREER', 'Park, MyCourt, or Pro-Am', '1v1, 2v2, or 3v3']::text[], false, 2, 1, 'direct', 'MyCAREER Park, MyCourt, or Pro-Am. 1v1, 2v2, or 3v3 run.', 'Total Score', array['Total Score', 'Rematch',  … N / Xbox Gamertag, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`

### supabase/migrations/20261222000001_bracket_only_tournaments.sql

- `-- format card, bracket size, prize structure and top-place payout split.` → `-- format card, bracket size, prize structure and top-place prize split.`

### supabase/migrations/20261222000004_realtime_chat.sql

- `raise exception 'Choose a wager or entry option.';` → `raise exception 'Choose an entry option.';`
- `-- The creator must be eligible for paid H2H before posting a paid wager card.` → `-- The creator must be eligible for paid H2H before posting a paid match card.`
- `raise exception 'Invalid wager amount.';` → `raise exception 'Invalid entry fee.';`
- `-- Paid wager invariant: BOTH entries must be funded before the match opens.` → `-- Paid match invariant: BOTH entries must be funded before the match opens.`
- `raise exception 'The challenge creator must complete location verification before accepting paid wagers.';` → `raise exception 'The challenge creator must complete location verification before accepting paid matches.';`
- `raise exception 'The challenge creator cannot take paid wagers from this location right now.';` → `raise exception 'The challenge creator cannot take paid matches from this location right now.';`
- `raise exception 'Paid Head-to-Head wagers are not available in the creator''s state.';` → `raise exception 'Paid Head-to-Head matches are not available in the creator''s state.';`
- `raise exception 'The challenge creator no longer has enough funds for this wager.';` → `raise exception 'The challenge creator no longer has enough funds for this match.';`

### supabase/migrations/20261222000006_region_restricted_hard_block.sql

- `-- once calendar-year net winnings or affiliate commissions reach the threshold.` → `-- once calendar-year net prizes or affiliate commissions reach the threshold.`
- `-- the calendar-year reporting threshold (net winnings or affiliate commissions).` → `-- the calendar-year reporting threshold (net prizes or affiliate commissions).`
- `raise exception 'OWNER_APPROVAL_REQUIRED: payouts above threshold need Owner final approval';` → `raise exception 'OWNER_APPROVAL_REQUIRED: withdrawals above threshold need Owner final approval';`
- `raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar payouts';` → `raise exception 'OWNER_APPROVAL_REQUIRED: only the Owner can release high-dollar withdrawals';`

### supabase/migrations/20261223000001_master_game_catalog.sql

- `-- * No changes to wallet/escrow, 10% platform fee, 2% referral payout,` → `-- * No changes to wallet/escrow, 10% platform fee, 2% referral commission,`
- `('nba2k27__mypark-court-1v1', 'nba2k27', 'MyPark Court · 1v1', 'MYPARK · 1V1', array['MyPark / Ante-Up', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 2, 1, 'direct', 'MyPark / Ante-Up 1v1 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k27__mypark-court-1v1', 'nba2k27', 'MyPark Court · 1v1', 'MYPARK · 1V1', array['MyPark / MyCourt', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 2, 1, 'direct', 'MyPark / MyCourt 1v1 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`
- `('nba2k27__mypark-court-2v2', 'nba2k27', 'MyPark Court · 2v2', 'MYPARK · 2V2', array['MyPark / Ante-Up', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 3, 2, 'direct', 'MyPark / Ante-Up 2v2 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k27__mypark-court-2v2', 'nba2k27', 'MyPark Court · 2v2', 'MYPARK · 2V2', array['MyPark / MyCourt', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 3, 2, 'direct', 'MyPark / MyCourt 2v2 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`

### supabase/migrations/20261223000002_app_backend_schema.sql

- `-- Additive schema for the app-facing wager + tournament backend.` → `-- Additive schema for the app-facing match + tournament backend.`
- `-- platform_settings: minimum account level / MMR required to enter wagers` → `-- platform_settings: minimum account level / MMR required to enter matches`
- `-- matches: app-facing wager columns (additive; existing columns untouched)` → `-- matches: app-facing match columns (additive; existing columns untouched)`
- `new.game_title := left(coalesce(v_name, new.game_id, 'Wager match'), 120);` → `new.game_title := left(coalesce(v_name, new.game_id, 'Match'), 120);`
- `new.format_name := case when new.format = '2v2' then '2v2 Wager' else '1v1 Wager' end;` → `new.format_name := case when new.format = '2v2' then '2v2 Match' else '1v1 Match' end;`

### supabase/migrations/20261223000003_app_backend_rpc.sql

- `-- * all stakes move Play Credits first, then Available Cash, into escrow` → `-- * all entry fees move Play Credits first, then Available Cash, into escrow`
- `-- * winner settlement: pot - platform_fee_pct (10%) -> winner Available Cash` → `-- * winner settlement: prize pool - platform_fee_pct (10%) -> winner Available Cash`
- `raise exception 'ACCOUNT_LEVEL_TOO_LOW: Reach account level % to enter this wager.', coalesce(v_s.min_match_account_level, 1);` → `raise exception 'ACCOUNT_LEVEL_TOO_LOW: Reach account level % to enter this match.', coalesce(v_s.min_match_account_level, 1);`
- `raise exception 'MMR_TOO_LOW: Reach % MMR to enter this wager.', coalesce(v_s.min_match_mmr, 0);` → `raise exception 'MMR_TOO_LOW: Reach % MMR to enter this match.', coalesce(v_s.min_match_mmr, 0);`
- `v_bucket_label || ' — referral payout',` → `v_bucket_label || ' — referral commission',`
- `-- Internal settlement for app wagers (called by confirm_match_score()).` → `-- Internal settlement for app matches (called by confirm_match_score()).`
- `-- Release both captains' escrow (equal stakes), pay the winner into Available Cash.` → `-- Release both captains' escrow (equal entry fees), pay the winner into Available Cash.`
- `'Match winnings · ' || coalesce(v_match.format_name, 'Wager'),` → `'Match prize · ' || coalesce(v_match.format_name, 'Match'),`
- `'H2H platform fee · ' || coalesce(v_match.format_name, 'Wager'), null,` → `'H2H platform fee · ' || coalesce(v_match.format_name, 'Match'), null,`
- `-- Create an open wager. entry_fee is the per-player stake; a 2v2 captain pays` → `-- Create an open match. entry_fee is the per-player entry fee; a 2v2 captain pays`
- `-- for the whole team (2 x entry_fee), so the pot is 2x team stake (4x entry_fee).` → `-- for the whole team (2 x entry_fee), so the prize pool is 2x team entry fee (4x entry_fee).`
- `v_format_name := case when v_format = '2v2' then '2v2 Wager' else '1v1 Wager' end;` → `v_format_name := case when v_format = '2v2' then '2v2 Match' else '1v1 Match' end;`
- `'Wager entry · ' || v_game.name,` → `'Match entry · ' || v_game.name,`
- `'Escrowed stake for ' || v_format_name,` → `'Escrowed entry fee for ' || v_format_name,`
- `-- Join an open wager as player_b (captain of the second side).` → `-- Join an open match as player_b (captain of the second side).`
- `'Wager entry · ' || coalesce(v_match.game_title, v_match.game_id),` → `'Match entry · ' || coalesce(v_match.game_title, v_match.game_id),`
- `'Escrowed stake for ' || coalesce(v_match.format_name, 'wager'),` → `'Escrowed entry fee for ' || coalesce(v_match.format_name, 'Match'),`
- `-- Report the score (captain only). Opponent must confirm before payout.` → `-- Report the score (captain only). Opponent must confirm before prize payment.`
- `-- Opponent confirms the reported score -> settlement + payout.` → `-- Opponent confirms the reported score -> settlement + prize payment.`
- `-- Cancel an open wager (creator only) -> full stake refund to the original buckets.` → `-- Cancel an open match (creator only) -> full entry-fee refund to the original buckets.`
- `raise exception 'NOT_CAPTAIN: Only the match creator can cancel an open wager.';` → `raise exception 'NOT_CAPTAIN: Only the match creator can cancel an open match.';`
- `raise exception 'INVALID_STATE: Only open wagers with no opponent can be cancelled.';` → `raise exception 'INVALID_STATE: Only open matches with no opponent can be cancelled.';`
- `'Wager cancelled · ' || coalesce(v_match.format_name, 'Wager'),` → `'Match cancelled · ' || coalesce(v_match.format_name, 'Match'),`
- `'Full stake returned to your wallet',` → `'Full entry fee returned to your wallet',`

### supabase/migrations/20261223000004_geo_gate_and_tournament_seed.sql

- `-- (public.assert_paid_action_allowed) to every new fund-locking wager RPC:` → `-- (public.assert_paid_action_allowed) to every new fund-locking match RPC:`
- `v_format_name := case when v_format = '2v2' then '2v2 Wager' else '1v1 Wager' end;` → `v_format_name := case when v_format = '2v2' then '2v2 Match' else '1v1 Match' end;`
- `'Wager entry · ' || v_game.name,` → `'Match entry · ' || v_game.name,`
- `'Escrowed stake for ' || v_format_name,` → `'Escrowed entry fee for ' || v_format_name,`
- `'Wager entry · ' || coalesce(v_match.game_title, v_match.game_id),` → `'Match entry · ' || coalesce(v_match.game_title, v_match.game_id),`
- `'Escrowed stake for ' || coalesce(v_match.format_name, 'wager'),` → `'Escrowed entry fee for ' || coalesce(v_match.format_name, 'Match'),`

### supabase/migrations/20261223000005_inhouse_geo_compliance.sql

- `-- Geo compliance gate: active signed receipt + live state switch + payout log.` → `-- Geo compliance gate: active signed receipt + live state switch + withdrawal log.`

### supabase/migrations/20261223000007_geo_log_references.sql

- `v_format_name := case when v_format = '2v2' then '2v2 Wager' else '1v1 Wager' end;` → `v_format_name := case when v_format = '2v2' then '2v2 Match' else '1v1 Match' end;`
- `'Wager entry · ' || v_game.name,` → `'Match entry · ' || v_game.name,`
- `'Escrowed stake for ' || v_format_name,` → `'Escrowed entry fee for ' || v_format_name,`
- `'Wager entry · ' || coalesce(v_match.game_title, v_match.game_id),` → `'Match entry · ' || coalesce(v_match.game_title, v_match.game_id),`
- `'Escrowed stake for ' || coalesce(v_match.format_name, 'wager'),` → `'Escrowed entry fee for ' || coalesce(v_match.format_name, 'Match'),`

### supabase/migrations/20261223000011_wallet_quotes_w9_card_settlement.sql

- `-- Geo compliance gate: active signed receipt + live state switch + payout log.` → `-- Geo compliance gate: active signed receipt + live state switch + withdrawal log.`

### supabase/migrations/20261224000002_twitch_oauth_tracking.sql

- `-- tracking and VOD timestamping for head-to-head wagers.` → `-- tracking and VOD timestamping for head-to-head matches.`
- `-- * confirm_match_score guard: automatic payout is frozen while a match is` → `-- * confirm_match_score guard: automatic prize release is frozen while a match is`
- `-- Opponent confirms the reported score -> settlement + payout.` → `-- Opponent confirms the reported score -> settlement + prize payment.`
- `-- Automatic payout is frozen while the match is flagged for a mid-match stream` → `-- Automatic prize release is frozen while the match is flagged for a mid-match stream`
- `raise exception 'PAYOUT_FROZEN: Automatic payout is frozen. This match is held for admin review.';` → `raise exception 'PAYOUT_FROZEN: Automatic prize release is frozen. This match is held for admin review.';`

### supabase/seed.sql

- `('nba2k27__mypark-court-1v1', 'nba2k27', 'MyPark Court · 1v1', 'MYPARK · 1V1', array['MyPark / Ante-Up', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 2, 1, 'direct', 'MyPark / Ante-Up 1v1 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k27__mypark-court-1v1', 'nba2k27', 'MyPark Court · 1v1', 'MYPARK · 1V1', array['MyPark / MyCourt', '1v1 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 2, 1, 'direct', 'MyPark / MyCourt 1v1 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`
- `('nba2k27__mypark-court-2v2', 'nba2k27', 'MyPark Court · 2v2', 'MYPARK · 2V2', array['MyPark / Ante-Up', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 3, 2, 'direct', 'MyPark / Ante-Up 2v2 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),` → `('nba2k27__mypark-court-2v2', 'nba2k27', 'MyPark Court · 2v2', 'MYPARK · 2V2', array['MyPark / MyCourt', '2v2 MyPark Court', '5-Min Quarters', 'Hall of Fame Difficulty']::text[], false, 3, 2, 'direct', 'MyPark / MyCourt 2v2 MyPark Court run. 5-minute … g / EA ID / 2K ID, confirm both players are in the match, and keep the final score screen or clip for disputes.', true),`

---

## AI Referee (`ai-referee/`)

### ai-referee/.env.example

- `# Optional default; a per-wager webhook_url overrides it.` → `# Optional default; a per-match webhook_url overrides it.`

### ai-referee/README.md

- `head-to-head wagers.` → `head-to-head matches.`
- `- **Web:** FastAPI + asyncio workers, multiple concurrent wagers, webhook callback.` → `- **Web:** FastAPI + asyncio workers, multiple concurrent matches, webhook callback.`
- `├── rules_engine.py # Dynamic wager rules (5 types), tie-breakers, state lock` → `├── rules_engine.py # Dynamic match rules (5 types), tie-breakers, state lock`
- `` | `MAX_CONCURRENT_MATCHES` | `10` | Active AI workers allowed; further wagers get `queue_full_manual_review` | `` → `` | `MAX_CONCURRENT_MATCHES` | `10` | Active AI workers allowed; further matches get `queue_full_manual_review` | ``
- `` | `MAX_WAGER_DURATION_SECONDS` | `14400` | Hard cap per wager | `` → `` | `MAX_WAGER_DURATION_SECONDS` | `14400` | Hard cap per match | ``
- `` | `WEBHOOK_URL` | unset | Default callback URL (per-wager `webhook_url` overrides it) | `` → `` | `WEBHOOK_URL` | unset | Default callback URL (per-match `webhook_url` overrides it) | ``
- `wager evaluation, events, proof paths, resolution, and webhook delivery state.` → `match evaluation, events, proof paths, resolution, and webhook delivery state.`
- `Works for safe match IDs even if the in-memory wager record no longer exists.` → `Works for safe match IDs even if the in-memory match record no longer exists.`
- `When the AI finishes recording a match, the service POSTs JSON to the per-wager` → `When the AI finishes recording a match, the service POSTs JSON to the per-match`
- `` payouts. The AI Stream Sandbox uses `POST /clip-review/sandbox-scan` from the `` → `` prize payments. The AI Stream Sandbox uses `POST /clip-review/sandbox-scan` from the ``
- `cover: rules engine (all 5 wager types, tie-breakers, overtime, state lock),` → `cover: rules engine (all 5 match types, tie-breakers, overtime, state lock),`
- `- Wager records, webhook state, and the live snapshot are in memory; proof` → `- Match records, webhook state, and the live snapshot are in memory; proof`

### ai-referee/cleanup_worker.py

- `"""Thread-safe JPEG proof writer shared by both player analyzers of a wager."""` → `"""Thread-safe JPEG proof writer shared by both player analyzers of a match."""`

### ai-referee/clip_review.py

- `simulated pace. No Gemini key is used and nothing is written to any wallet, match or payout.` → `simulated pace. No Gemini key is used and nothing is written to any wallet, match or prize payment.`

### ai-referee/main.py

- `webhook_url: str | None = Field(default=None, description="Per-wager callback URL; falls back to WEBHOOK_URL")` → `webhook_url: str | None = Field(default=None, description="Per-match callback URL; falls back to WEBHOOK_URL")`
- `"""In-memory wager registry + worker orchestration (single process)."""` → `"""In-memory match registry + worker orchestration (single process)."""`
- `"""Drop old completed in-memory wager records (workers already released).` → `"""Drop old completed in-memory match records (workers already released).`
- `retaining every finished wager snapshot forever.` → `retaining every finished match snapshot forever.`
- `detail={"error": "MATCH_ID_EXISTS", "message": f"Wager {match_id} already exists."},` → `detail={"error": "MATCH_ID_EXISTS", "message": f"Match {match_id} already exists."},`
- `raise HTTPException(status_code=404, detail={"error": "WAGER_NOT_FOUND", "message": f"Unknown wager {match_id}"})` → `raise HTTPException(status_code=404, detail={"error": "WAGER_NOT_FOUND", "message": f"Unknown match {match_id}"})` (×2)
- `"Self-hosted computer-vision referee for head-to-head wager streams. "` → `"Self-hosted computer-vision referee for head-to-head match streams. "`

### ai-referee/ocr_readers.py

- `"""Call after the wager accepts an event (e.g. contract type verified)."""` → `"""Call after the match accepts an event (e.g. contract type verified)."""`

### ai-referee/rules_engine.py

- `"""Dynamic wager rules engine.` → `"""Dynamic match rules engine.`
- `wager types:` → `match types:`
- `"""Stateful per-wager evaluator. Create one instance for each active wager."""` → `"""Stateful per-match evaluator. Create one instance for each active match."""`

### ai-referee/stream_worker.py

- `"""Stream capture, integrity checks, per-player vision analysis and wager orchestration.` → `"""Stream capture, integrity checks, per-player vision analysis and match orchestration.`
- `` Layer 3 worker pipeline (one ``RefereeWorker`` per active wager, two concurrent `` → `` Layer 3 worker pipeline (one ``RefereeWorker`` per active match, two concurrent ``
- `player stream loops per wager):` → `player stream loops per match):`
- `# 5) Active contract box OCR (cross-reference for typed wagers) + banners.` → `# 5) Active contract box OCR (cross-reference for typed matches) + banners.`
- `# RefereeWorker: coordinates two player streams + rules engine for one wager` → `# RefereeWorker: coordinates two player streams + rules engine for one match`
- `"""Run the wager until the AI verdict is recorded. Returns the final payload."""` → `"""Run the match until the AI verdict is recorded. Returns the final payload."""`
- `# the wager does not occupy a worker slot indefinitely.` → `# the match does not occupy a worker slot indefinitely.`

### ai-referee/tests/test_api.py

- `# Webhook is not configured for this wager.` → `# Webhook is not configured for this match.`
- `# Resolving the first wager frees the slot; standard player submission is not needed for the cap.` → `# Resolving the first match frees the slot; standard player submission is not needed for the cap.`

### ai-referee/tests/test_rules_engine.py

- `"""Unit tests for the dynamic wager rules engine (all five wager types)."""` → `"""Unit tests for the dynamic match rules engine (all five match types)."""`

### ai-referee/tests/test_stream_worker.py

- `# Banner appears, but active contract box says RECON (wager wanted BOUNTY).` → `# Banner appears, but active contract box says RECON (match wanted BOUNTY).`

---

## Tests, scripts, docs & config

### docs/twitch-staging-rollout.md

- `Use two Twitch accounts linked to two VANTA accounts. Use a free or low-fee wager format if fees block the test.` → `Use two Twitch accounts linked to two VANTA accounts. Use a free or low-fee match format if fees block the test.`
- `- [ ] Normal match (no disconnect) → confirm score → payout succeeds → VOD links generated.` → `- [ ] Normal match (no disconnect) → confirm score → prize payment succeeds → VOD links generated.`

### scripts/gen-catalog-sql.mjs

- `-- * No changes to wallet/escrow, 10% platform fee, 2% referral payout,` → `-- * No changes to wallet/escrow, 10% platform fee, 2% referral commission,`

### scripts/verify-twitch-migration.mjs

- `ok('winner received payout ledger row (pot 50 - 10% fee = 45)', !!payout && Number(payout.amount) === 45, JSON.stringify(payout));` → `ok('winner received prize ledger row (prize pool 50 - 10% fee = 45)', !!payout && Number(payout.amount) === 45, JSON.stringify(payout));`
- `` values ('stream_offline', $1, 'alpha', $2, $3, 'Twitch EventSub stream.offline: alphatv went offline mid-match at 2026-12-24T12:00:00.000Z. Automatic payout is frozen until staff reviews the VOD.', 'twitch_eventsub', 'msg-1') returning id`, `` → `` values ('stream_offline', $1, 'alpha', $2, $3, 'Twitch EventSub stream.offline: alphatv went offline mid-match at 2026-12-24T12:00:00.000Z. Automatic prize release is frozen until staff reviews the VOD.', 'twitch_eventsub', 'msg-1') returning id`, ``
- `` values ($1, null, 'System', 'system', 'system', 'Player 1 (@alpha) stream went offline mid-match at 2026-12-24T12:00:00.000Z. Match held for admin review — automatic payout is frozen.') returning id`, `` → `` values ($1, null, 'System', 'system', 'system', 'Player 1 (@alpha) stream went offline mid-match at 2026-12-24T12:00:00.000Z. Match held for admin review — automatic prize release is frozen.') returning id`, ``

### tests/tournament-duo-payout.test.mjs

- `// Terms shown at entry: 2 teams × $15 = $30 pot, $3 fee, $27 net pool, $13.50 champion prize.` → `// Terms shown at entry: 2 teams × $15 = $30 prize pool, $3 fee, $27 net pool, $13.50 champion prize.`
- `test('Single Payer duo without accepted payout terms does not split the prize', () => {` → `test('Single Payer duo without accepted prize terms does not split the prize', () => {`

### tests/twitch-webhook.test.mjs

- `test('stream.offline from Player 1 flags the disconnect, freezes payout and opens a staff case', async () => {` → `test('stream.offline from Player 1 flags the disconnect, freezes prize release and opens a staff case', async () => {`
- `` `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic payout is frozen for admin review.`, `` → `` `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`, ``
- `assert.match(disputeInsert.row.details, /Automatic payout is frozen for admin review\.$/);` → `assert.match(disputeInsert.row.details, /Automatic prize release is frozen for admin review\.$/);`
- `assert.match(messageInsert.row.body, /automatic payout is frozen/i);` → `assert.match(messageInsert.row.body, /automatic prize release is frozen/i);`
- `` const prior = `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic payout is frozen for admin review.`; `` → `` const prior = `Player 1 (@alpha) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`; ``
- `` `${prior}\nPlayer 2 (@bravo) stream went offline mid-match at ${ISO_NOW}. Automatic payout is frozen for admin review.`, `` → `` `${prior}\nPlayer 2 (@bravo) stream went offline mid-match at ${ISO_NOW}. Automatic prize release is frozen for admin review.`, ``
- `test('retry after a partial failure completes the payout freeze and opens the case', async () => {` → `test('retry after a partial failure completes the prize freeze and opens the case', async () => {`
- `assert.equal(fake.tables.matches[0].p1_disconnected_at, ISO_NOW, 'payout is already frozen after the claim');` → `assert.equal(fake.tables.matches[0].p1_disconnected_at, ISO_NOW, 'prize release is already frozen after the claim');`
- `assert.match(fake.tables.match_messages[0].body, /automatic payout is frozen/i);` → `assert.match(fake.tables.match_messages[0].body, /automatic prize release is frozen/i);`

### tests/verify-live-ready.test.mjs

- `title: 'WZ wagers',` → `title: 'WZ Ranked',`

### vite.config.ts

- `* Dev/preview proxy: the public /watch feed polls GET /wager/{match_id} and the` → `* Dev/preview proxy: the public /watch feed polls the AI referee match feed (GET /wager/{match_id})`
- `* AI Stream Sandbox calls POST /clip-review/sandbox-scan on the same origin.` → `* and the AI Stream Sandbox calls POST /clip-review/sandbox-scan on the same origin.`

---

## New files

- `src/lib/terminology.ts` — `formatNameLabel()` (shared display helper for legacy backend `format_name` labels), `normalizeLegacyText()` (rule list mapping each legacy phrase to its replacement), and `normalizeLegacyDatabaseCopy()` (applies the rules to saved demo records on load, skipping ids, keys, enum values, usernames and handles).
- `supabase/migrations/20261224000003_terminology_backfill.sql` — idempotent text backfill for rows created before the sweep: legacy `format_name` values (`1v1 Wager` → `1v1 Match`, `2v2 Wager` → `2v2 Match`), ledger titles/details (`Match winnings ·` → `Match prize ·`, `Wager entry ·` → `Match entry ·`, `Escrowed stake for` → `Escrowed entry fee for`, `Full stake returned to your wallet` → `Full entry fee returned to your wallet`, `— referral payout` → `— referral commission`, `Dispute award · prize payout` → `Dispute award · prize payment`), Twitch stream-offline narration (`Automatic payout is frozen` → `Automatic prize release is frozen`), and templated staff audit summaries (payout bucket labels → reward bucket labels, `Payout split` → `Prize split`, `Payouts above` → `Withdrawals above`).

