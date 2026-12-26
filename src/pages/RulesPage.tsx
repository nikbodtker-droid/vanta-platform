import { useState } from 'react';
import {
  ArrowUpRight,
  BadgeCheck,
  Ban,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileVideo,
  Info,
  Landmark,
  Lock,
  MapPin,
  Percent,
  Scale,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Target,
  Trophy,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { falseReportWarning } from '../lib/penalties';
import {
  TIER_META,
  TIER_ORDER,
  getTier,
} from '../data/games';
import { achDepositFee, h2hFeeAmount, h2hNetPayout, h2hPot, pctLabel } from '../lib/fees';
import {
  RESTRICTED_DEFAULT_STATE_CODES,
  VPN_BLOCK_MESSAGE,
  stateAllowsPaidPlay,
  stateBlockedMessage,
  stateNameFor,
  statePermissionFor,
} from '../lib/stateCompliance';
import { money } from '../lib/format';
import { SrPill } from '../components/ui';

interface SectionMeta {
  id: string;
  num: string;
  label: string;
  icon: LucideIcon;
}

const SECTIONS: SectionMeta[] = [
  { id: 'eligibility', num: '01', label: 'Eligibility & compliance', icon: ShieldCheck },
  { id: 'skill', num: '02', label: 'Skill ratings & tiers', icon: Target },
  { id: 'fees', num: '03', label: 'Fees, deposits & withdrawals', icon: Percent },
  { id: 'match-rules', num: '04', label: 'Match & score rules', icon: Swords },
  { id: 'disputes', num: '05', label: 'Disputes & evidence', icon: ShieldAlert },
  { id: 'fair-play', num: '06', label: 'Fair Play & anti-cheat', icon: Scale },
  { id: 'faq', num: '07', label: 'FAQ', icon: Info },
];

const FAQS = [
  {
    q: 'How does balanced skill matchmaking work?',
    a: 'Balanced Skill (Recommended) starts searching inside ±150 SR of your rating for the first 15 seconds. If no opponent is locked, the window automatically widens to ±350 SR from 15–30 seconds so queues stay fast. Any Skill (Fastest) skips the narrow window and matches across all skill levels. You always see the opponent’s scouting report and get 15 seconds to accept before any entry fee is locked.',
  },
  {
    q: 'What does the “New Player” badge mean?',
    a: 'A New Player has completed fewer than 5 matches on VANTA. Every new account starts at 1000 SR (Bronze). The badge helps you understand exactly who you are accepting before you lock your entry.',
  },
  {
    q: 'How is the winner prize calculated?',
    a: 'For Head-to-Head matches, both players pay the same entry fee. Total prize pool = entry × 2. VANTA keeps a flat 10% platform software fee, and the winner receives the remaining 90%. Example: $25 entry × 2 = $50 prize pool, minus $5 fee = $45.00 net prize. Every custom H2H wizard and open challenge card shows the exact net prize before you commit. Entries spend Play Credits first and Available Cash second, prizes always land in Available Cash, and active VIPs earn 2% cashback on their own entry fee (capped at the 10% H2H cut).',
  },
  {
    q: 'When do ACH deposits unlock for play?',
    a: 'Deposits are collected by ACH bank debit through GoCardless and appear in Transaction History → Pending instead of your active balance. ACH deposits take up to 5 business days to clear. When the debit settles (or when you use the sandbox Simulate Clear action in demo mode), the full wallet credit moves to Available Cash and unlocks for entry fees and withdrawals. Card deposits flagged for payment/verification review also sit in Pending as Card Hold — Under Review. The 0.5% ACH processing fee (maximum $5.00) is paid at checkout and is not added to your wallet credit.',
  },
  {
    q: 'How do withdrawals work?',
    a: 'You can withdraw to PayPal by email or Venmo by @username or U.S. phone number. The legal name on the PayPal or Venmo account must match your VANTA profile. Every month includes 1 free standard withdrawal ($0.00 fee). Each additional standard withdrawal that month costs $1.50. Standard withdrawals arrive in 1–5 business days after admin approval. Requests appear as Pending Review in your ledger until they are approved. Active VIPs get unlimited free standard withdrawals each month (or the Owner-configured VIP allowance). Play Credits are never withdrawable — only Available Cash can be withdrawn.',
  },
  {
    q: 'What are Play Credits, Available Cash and VIP cashback?',
    a: 'Your wallet has two active balance buckets: Play Credits and Available Cash. Play Credits hold non-withdrawable VIP cashback and Standard affiliate rewards, and they are always spent first on paid H2H entries and tournament entries before Available Cash is touched (for example, $3.50 Play Credits + $6.50 Available Cash on a $10 entry). Available Cash is withdrawable and is spent second. Clearing ACH bank deposits, card verification holds and withdrawals awaiting staff approval live in Transaction History → Pending until settled, so they never inflate your active balances. If you win a match entered with Play Credits, the prize moves into Available Cash. Active VIP members earn 2% cashback on every paid H2H match — 2% of their own entry fee, capped at the 10% H2H cut so the platform retains 8% net — and 2% of every paid tournament entry, funded out of the platform fee cut.',
  },
  {
    q: 'How does the Refer & Earn affiliate program work?',
    a: 'Your referral link unlocks after 10 settled paid H2H matches or 10 settled paid tournament entries (free-entry tournaments never count). Active VIP Pass members skip the wait: their referral link unlocks immediately when they subscribe. Once unlocked, you earn a 2% commission whenever a referred friend finishes a paid H2H match or a paid tournament and the score is confirmed. Commissions are calculated and added to your account automatically — there is nothing to claim. Both Standard VIP and unlocked Free referrals receive commissions in Play Credits (Bonus Balance); Play Credits require play-through in paid matches before winnings can be withdrawn and are never directly withdrawable as unplayed cash. Creator Partners are approved by staff and receive their agreed 0.5%–10.0% rate in Available Cash with 0x play-through plus Complimentary Creator VIP ($0.00). Free tournaments, same-IP signups and self-referrals never earn commissions.',
  },
  {
    q: 'How do disputes and evidence work?',
    a: 'If a reported score is wrong, open a dispute within the 10-minute evidence window. You can drag and drop video or screenshot files, or paste a Twitch VOD / unlisted YouTube link with a required timestamp. After you submit, the match status becomes Disputed, prizes are held, and our Fair Play team reviews both players’ evidence within 24 hours. Decisions are final. False disputes can lower your Fair-Play score.',
  },
  {
    q: 'Is VANTA available in my state?',
    a: 'VANTA uses per-state access permissions that the Owner can change at any time in Platform Settings → State Permissions. The 14 restricted states are switched OFF by default and the entire website is blocked there behind a full-screen Region Restricted notice: “VANTA Skill Arena is not currently available in [State Name]. Access will unlock automatically if/when your state is enabled.” The other 36 states + D.C. (including Alabama) are ON by default with all four modes enabled (Paid H2H Matches, Dynamic Prize Pool Tournaments, Guaranteed Fixed-Prize Tournaments and Free ($0) Tournaments), and the Owner can flip any state ON or OFF with one click. Your location is checked with server-side IP geolocation and VPN / proxy detection; a VPN, proxy or datacenter IP blocks the entire site, including registration, lobbies, deposits and free or paid events. You must be 18 or older to enter paid contests.',
  },
];

export function RulesPage() {
  const { db, profile } = useApp();
  const [openFaq, setOpenFaq] = useState<number | null>(0);
  const fee = db.settings;
  const h2hPctLabel = pctLabel(fee.h2hFeePct);
  const h2hKeepLabel = pctLabel(Math.max(0, 100 - fee.h2hFeePct));
  const tourPctLabel = pctLabel(fee.tournamentFeePct);
  const tourKeepLabel = pctLabel(Math.max(0, 100 - fee.tournamentFeePct));
  const examplePot = h2hPot(25);
  const exampleFee = h2hFeeAmount(examplePot, fee);
  const exampleNet = h2hNetPayout(examplePot, fee);
  const achExampleFee = achDepositFee(50, fee);
  // Live timer rules: Owner Settings values flow straight into the handbook copy.
  const windowMins = db.rules.matchExpirationMins;
  const h2hTimerAdjective = windowMins % 60 === 0 ? `${windowMins / 60}-hour` : `${windowMins}-minute`;
  const h2hWindowHours = windowMins % 60 === 0 ? `${windowMins / 60} hours` : `${windowMins} minutes`;
  const h2hWindowClock = `${String(Math.floor(windowMins / 60)).padStart(2, '0')}:${String(windowMins % 60).padStart(2, '0')}:00`;
  const h2hWindowLabel = `${h2hWindowHours} (${h2hWindowClock})`;
  const matchExpiryRule = `Matches must be played and a score reported within ${h2hWindowLabel} of acceptance. If no score is submitted when the ${h2hTimerAdjective} timer expires, both players automatically receive a 100% full refund ($0 fee).`;
  const instantConfirmRule = `When both players report or confirm the same score, funds release instantly (and tournament winners advance immediately). Otherwise, the opponent has ${db.rules.scoreConfirmMins} minutes to confirm or dispute before the score auto-confirms.`;
  const cashbackLabel = pctLabel(db.monetization.cashbackPct);
  // FAQ answers quote the live fee engine instead of hard-coded handbook numbers.
  const faqs = FAQS.map((item) => ({
    q: item.q,
    a: item.a
      .replace('flat 10% platform software fee', `flat ${h2hPctLabel} platform software fee`)
      .replace('remaining 90%', `remaining ${h2hKeepLabel}`)
      .replace('minus $5 fee = $45.00 net prize', `minus ${money(exampleFee)} fee = ${money(exampleNet)} net prize`)
      .replace(
        'The 0.5% ACH processing fee (maximum $5.00)',
        `The ${pctLabel(fee.achFeePct)} ACH processing fee (maximum ${money(fee.achFeeCap)})`,
      )
      .replace(
        'includes 1 free standard withdrawal ($0.00 fee)',
        `includes ${fee.freeMonthlyWithdrawals} free standard withdrawal${fee.freeMonthlyWithdrawals === 1 ? '' : 's'} ($0.00 fee)`,
      )
      .replace('costs $1.50', `costs ${money(fee.extraWithdrawalFee)}`)
      .replace(
        'earn 2% cashback on every paid H2H match — 2% of their own entry fee',
        `earn ${cashbackLabel} cashback on every paid H2H match — ${cashbackLabel} of their own entry fee`,
      )
      .replace('and 2% of every paid tournament entry', `and ${cashbackLabel} of every paid tournament entry`)
      .replace('earn 2% cashback', `earn ${cashbackLabel} cashback`)
      .replace('within the 10-minute evidence window', `within the ${db.rules.disputeEvidenceMins}-minute evidence window`)
      .replace('Open a dispute within the 10-minute evidence window', `Open a dispute within the ${db.rules.disputeEvidenceMins}-minute evidence window`)
      .replace('open a dispute within the 10-minute evidence window', `open a dispute within the ${db.rules.disputeEvidenceMins}-minute evidence window`)
      .replace('after 10 paid H2H matches or 1 paid tournament entry', 'after 10 settled paid H2H matches or 10 settled paid tournament entries')
      .replace('Active VIP Pass members', `Active ${db.monetization.tierName} members`)
      .replace('earn a 2% commission', `earn a ${pctLabel(db.monetization.affiliateCommissionPct)} commission`),
  }));
  faqs.push(
    {
      q: `What happens if no score is reported within the ${h2hTimerAdjective} match window?`,
      a: `${matchExpiryRule} Both players receive their entry fee back in the same Play Credits / Available Cash split they paid with, the platform fee is $0, and no Skill Rating penalty is applied. Transaction History logs “Match Expired (Unplayed) — 100% Refund”. If a score was submitted before 00:00:00, the match is not refunded and stays active through normal score confirmation.`,
    },
    {
      q: 'When do funds release or tournament winners advance?',
      a: `${instantConfirmRule} Conflicting scores immediately open the ${db.rules.disputeEvidenceMins}-minute Dispute Evidence Modal displaying the ${db.rules.strikeTiers.length}-strike false-report penalty warning. In H2H, the winner's net prize lands in Available Cash, both Skill Ratings update and ${cashbackLabel} VIP Play Credits are credited. In bracket tournaments, the winner advances to the next slot immediately.`,
    },
  );
  const tier = getTier(profile.sr);
  const stateCodeResolved = db.onboarding.stateCode ?? profile.stateCode ?? null;
  const stateLabel = stateCodeResolved ?? '—';
  const statePerm = statePermissionFor(db.stateCompliance, stateCodeResolved);
  const paidOpen = stateAllowsPaidPlay(statePerm);
  const vpnActive = Boolean(db.geolocation.current?.vpnFlag);
  const restrictedNames = RESTRICTED_DEFAULT_STATE_CODES.map(
    (code) => `${stateNameFor(code)} (${code})`,
  ).join(', ');
  const tierColor = TIER_META[tier].color;

  return (
    <div className="page rules-page">
      <div className="container">
        <header className="rules-head">
          <div className="rules-head-copy">
            <span className="eyebrow">
              <span className="live-dot" /> RULES &amp; FAIR PLAY // PLAYER HANDBOOK
            </span>
            <h1>
              SKILL WINS. <span className="grad-cyan">ALWAYS.</span>
            </h1>
            <p>
              Clear rules, transparent fees, and a level playing field. Read exactly how
              matchmaking, scoring, disputes, and prize payments work before you lock an entry.
            </p>
            <div className="rules-head-chips">
              <span className="cc-tag">18+ only</span>
              <span className="cc-tag cyan">U.S. eligible states</span>
              <span className="cc-tag">Skill-based contests</span>
              <span className="cc-tag cyan">
                {h2hWindowLabel} match window · 100% refund if unplayed
              </span>
              <span className="cc-tag">{h2hPctLabel} H2H platform fee</span>
            </div>
          </div>
          <div className="rules-status glass-panel">
            <div className="rules-status-head">
              <span className="eyebrow">YOUR COMPLIANCE SNAPSHOT</span>
              <BadgeCheck size={18} className="verified-icon" />
            </div>
            <div className="rules-status-grid">
              <div>
                <span>AGE GATE</span>
                <strong className="emerald">
                  <CheckCircle2 size={14} /> 18+ VERIFIED
                </strong>
              </div>
              <div>
                <span>STATE</span>
                <strong className={paidOpen && !vpnActive ? '' : 'amber'}>
                  <MapPin size={14} /> {stateLabel} ·{' '}
                  {vpnActive
                    ? 'VPN / PROXY DETECTED'
                    : !paidOpen && !statePerm.freeTournaments
                      ? 'REGION RESTRICTED'
                      : paidOpen
                        ? 'FULL ACCESS'
                        : 'FREE ($0) ONLY'}
                </strong>
              </div>
              <div>
                <span>SKILL RATING</span>
                <strong>
                  <SrPill sr={profile.sr} />
                </strong>
              </div>
              <div>
                <span>FAIR PLAY</span>
                <strong className="emerald">{profile.fairPlayPct}% CLEAN</strong>
              </div>
            </div>
            <div className="sandbox-note">
              <span className="live-dot emerald" />
              SANDBOX HANDBOOK — demo rules, no real money
            </div>
          </div>
        </header>

        <div className="rules-layout">
          <aside className="rules-sidebar">
            <nav className="rules-nav glass-panel" aria-label="Rules sections">
              <span className="eyebrow">ON THIS PAGE</span>
              {SECTIONS.map((section) => (
                <a key={section.id} href={`#${section.id}`} className="rules-nav-link">
                  <span>{section.num}</span>
                  {section.label}
                </a>
              ))}
            </nav>
            <div className="rules-side-card glass-panel">
              <span className="eyebrow">FAIR PLAY PLEDGE</span>
              <p>
                Real competition requires real trust. Report honestly, record your matches, and keep
                every dispute backed by evidence.
              </p>
              <div className="rules-side-badge">
                <ShieldCheck size={15} />
                <span>Clean Match % is built from completed matches without upheld disputes.</span>
              </div>
            </div>
            <div className="rules-side-card glass-panel">
              <span className="eyebrow">SANDBOX CONTROLS</span>
              <p>
                Need a fresh start? Open your player profile from the avatar in the top bar and
                choose <strong>Reset demo data</strong> to restore balances, matches, and the
                onboarding gate.
              </p>
            </div>
          </aside>

          <div className="rules-content">
            <section id="eligibility" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">01</span>
                <div>
                  <span className="eyebrow">ELIGIBILITY &amp; COMPLIANCE</span>
                  <h2>Who can compete for cash prizes</h2>
                </div>
                <span className="rules-section-icon">
                  <ShieldCheck size={20} />
                </span>
              </div>
              <p className="rules-lead">
                VANTA is a skill-based competition platform for adults in eligible U.S. states.
                Every player passes an age and state eligibility check before entering the arena.
              </p>
              <div className="rules-check-grid">
                <div>
                  <CheckCircle2 size={16} />
                  <div>
                    <strong>18 years or older</strong>
                    <span>Government-issued ID may be requested during withdrawal review.</span>
                  </div>
                </div>
                <div>
                  <MapPin size={16} />
                  <div>
                    <strong>Eligible U.S. state</strong>
                    <span>Your state is verified on first visit and stored with your profile.</span>
                  </div>
                </div>
                <div>
                  <BadgeCheck size={16} />
                  <div>
                    <strong>One account per person</strong>
                    <span>Duplicate accounts, shared logins, and boosting are prohibited.</span>
                  </div>
                </div>
                <div>
                  <Scale size={16} />
                  <div>
                    <strong>Skill-based competition</strong>
                    <span>Outcomes depend on player skill and performance.</span>
                  </div>
                </div>
              </div>
              <div className="inline-note amber-note">
                <Info size={15} />
                <span>
                  <strong>Per-state access &amp; mode permissions:</strong> the Owner flips any of the
                  50 states + D.C. ON or OFF with one click in Platform Settings → State Permissions.
                  The 14 restricted states ({restrictedNames}) are OFF by default and hard-block the
                  entire website, including registration, lobbies, deposits and free or paid events: “
                  {stateBlockedMessage('[State Name]')}” All four modes are ON in the other 36 states +
                  D.C. (including Alabama). VPN, proxy or datacenter IPs block the entire site: “
                  {VPN_BLOCK_MESSAGE}”
                </span>
              </div>
            </section>

            <section id="skill" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">02</span>
                <div>
                  <span className="eyebrow">SKILL RATINGS &amp; TIERS</span>
                  <h2>How your Skill Rating (SR) works</h2>
                </div>
                <span className="rules-section-icon">
                  <Target size={20} />
                </span>
              </div>
              <p className="rules-lead">
                Every new player starts at <strong>1000 SR</strong>. Wins move you up, losses move
                you down, and your tier badge always shows where you stand. SR powers balanced
                matchmaking and similar-skill restrictions.
              </p>
              <div className="tier-rules-grid">
                {TIER_ORDER.map((name) => {
                  const meta = TIER_META[name];
                  return (
                    <div
                      key={name}
                      className="tier-rule-card"
                      style={{
                        borderColor: meta.border,
                        background: `linear-gradient(180deg, ${meta.bg}, rgba(13,17,26,.4))`,
                      }}
                    >
                      <span className="tier-gem" style={{ background: meta.color }} />
                      <strong style={{ color: meta.color }}>{name}</strong>
                      <span>
                        {name === 'Diamond'
                          ? '1700+ SR'
                          : name === 'Bronze'
                            ? 'Below 1200 SR'
                            : `${meta.min}–${meta.max} SR`}
                      </span>
                      {name === tier && <em>YOUR TIER</em>}
                    </div>
                  );
                })}
              </div>
              <div className="sr-rules-strip">
                <div>
                  <span>STARTING SR</span>
                  <strong>1000</strong>
                  <em>Bronze</em>
                </div>
                <span className="sr-arrow">→</span>
                <div>
                  <span>WIN</span>
                  <strong className="emerald">+24 SR</strong>
                  <em>per confirmed win</em>
                </div>
                <span className="sr-arrow">→</span>
                <div>
                  <span>LOSS</span>
                  <strong className="crimson">−18 SR</strong>
                  <em>per confirmed loss</em>
                </div>
                <span className="sr-arrow">→</span>
                <div>
                  <span>YOUR CURRENT SR</span>
                  <strong style={{ color: tierColor }}>{profile.sr}</strong>
                  <em>{tier} tier</em>
                </div>
              </div>
              <div className="rules-two-col">
                <div>
                  <h3>Balanced Skill (Recommended)</h3>
                  <p>
                    The queue starts at <strong>±150 SR</strong> for the first 15 seconds. If no
                    match is found, the window automatically widens to <strong>±350 SR</strong> from
                    15–30 seconds. You get a 15-second scouting card before any entry locks.
                  </p>
                </div>
                <div>
                  <h3>Any Skill (Fastest)</h3>
                  <p>
                    Skips the narrow skill window and matches across all skill levels for the
                    fastest possible queue. The scouting card still shows the opponent’s SR, record,
                    form, and Fair-Play score before you accept.
                  </p>
                </div>
              </div>
            </section>

            <section id="fees" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">03</span>
                <div>
                  <span className="eyebrow">FEES, DEPOSITS &amp; WITHDRAWALS</span>
                  <h2>Every fee, in plain sight</h2>
                </div>
                <span className="rules-section-icon">
                  <Percent size={20} />
                </span>
              </div>
              <div className="rules-fee-grid">
                <div className="rules-fee-card">
                  <span className="rules-fee-icon emerald">
                    <Trophy size={18} />
                  </span>
                  <span className="eyebrow">H2H &amp; TOURNAMENTS</span>
                  <h3>{h2hPctLabel} platform software fee</h3>
                  <p>
                    Both H2H players pay the same entry. The prize pool is <strong>entry × 2</strong>.
                    VANTA keeps a flat {h2hPctLabel} of the prize pool; the winner receives {h2hKeepLabel}.
                  </p>
                  <div className="rules-example">
                    <span>$25 entry × 2</span>
                    <strong>{money(examplePot)} prize pool</strong>
                    <span>− {h2hPctLabel} fee</span>
                    <strong className="amber">−{money(exampleFee)}</strong>
                    <span className="total">Net winner prize</span>
                    <strong className="total emerald">{money(exampleNet)}</strong>
                  </div>
                  <p className="rules-fine">
                    Tournament prize pools are built after the {tourPctLabel} tournament fee: pool =
                    entrants × entry fee × (1 − {tourPctLabel}), so {tourKeepLabel} of entries stay in the
                    pool.
                  </p>
                </div>

                <div className="rules-fee-card">
                  <span className="rules-fee-icon amber">
                    <Landmark size={18} />
                  </span>
                  <span className="eyebrow">DEPOSITS</span>
                  <h3>ACH via GoCardless</h3>
                  <p>
                    Deposits are debited from your U.S. bank account. The itemized disclosure is
                    shown live before you authorize.
                  </p>
                  <div className="rules-example">
                    <span>Wallet deposit credit</span>
                    <strong>$50.00</strong>
                    <span>ACH processing fee</span>
                    <strong className="amber">{money(achExampleFee)}</strong>
                    <span className="total">Total bank debit</span>
                    <strong className="total emerald">{money(50 + achExampleFee)}</strong>
                  </div>
                  <p className="rules-fine">
                    ACH fee = {pctLabel(fee.achFeePct)} of the deposit, capped at {money(fee.achFeeCap)}. The fee is
                    paid at checkout and never added to your wallet. ACH deposits clear in up to 5
                    business days and stay in Transaction History → Pending until unlocked. Card
                    deposits flagged for verification review appear there as Card Hold — Under Review.
                  </p>
                </div>

                <div className="rules-fee-card">
                  <span className="rules-fee-icon cyan">
                    <Wallet size={18} />
                  </span>
                  <span className="eyebrow">WITHDRAWALS</span>
                  <h3>PayPal &amp; Venmo withdrawals</h3>
                  <p>
                    Withdraw from Available Balance to PayPal (email) or Venmo (@username or U.S.
                    phone number).
                  </p>
                  <div className="rules-example">
                    <span>Free withdrawals every month</span>
                    <strong className="emerald">{fee.freeMonthlyWithdrawals} / month</strong>
                    <span>Fee on free monthly withdrawals</span>
                    <strong className="emerald">$0.00</strong>
                    <span>Each additional withdrawal</span>
                    <strong className="amber">{money(fee.extraWithdrawalFee)}</strong>
                    <span className="total">Standard arrival time</span>
                    <strong className="total">1–5 business days</strong>
                  </div>
                  <p className="rules-fine">
                    The legal name on your PayPal or Venmo account must match your VANTA profile
                    legal name. Requests sit in Pending Review until an admin approves the withdrawal.
                  </p>
                </div>
              </div>
            </section>

            <section id="match-rules" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">04</span>
                <div>
                  <span className="eyebrow">MATCH &amp; SCORE RULES</span>
                  <h2>From locked entry to paid out</h2>
                </div>
                <span className="rules-section-icon">
                  <Swords size={20} />
                </span>
              </div>
              <div className="rules-rule-callout">
                <div>
                  <Clock size={18} />
                  <div>
                    <strong>{h2hTimerAdjective.toUpperCase()} MATCH COUNTDOWN &amp; 100% REFUND</strong>
                    <p>{matchExpiryRule}</p>
                  </div>
                </div>
                <div>
                  <CheckCircle2 size={18} />
                  <div>
                    <strong>INSTANT SETTLEMENT WHEN BOTH PLAYERS AGREE</strong>
                    <p>{instantConfirmRule}</p>
                  </div>
                </div>
              </div>
              <div className="rules-flow">
                <div className="rules-flow-step">
                  <span className="rules-flow-num">1</span>
                  <div>
                    <strong>Lock entry</strong>
                    <p>
                      Accepting a match or entering a tournament deducts the entry fee from
                      Available Balance instantly. Both H2H entries sit in escrow until settlement.
                    </p>
                  </div>
                  <Lock size={17} />
                </div>
                <div className="rules-flow-step">
                  <span className="rules-flow-num">2</span>
                  <div>
                    <strong>Play within the {h2hTimerAdjective} window</strong>
                    <p>
                      {matchExpiryRule} Copy both gamertags from the VS banner and follow the
                      party-up instruction for your format. The live countdown starts the moment the
                      match is accepted. Record 720p+ video: Twitch VOD or a local clip kept until
                      the prize is paid.
                    </p>
                  </div>
                  <Clock size={17} />
                </div>
                <div className="rules-flow-step">
                  <span className="rules-flow-num">3</span>
                  <div>
                    <strong>Report the final score</strong>
                    <p>
                      Use the large score inputs in the match room. Enter whole numbers for Your
                      Score and Opponent’s Score. Tied scores go to that game’s official tiebreaker
                      for the format, set by the Owner in the Game &amp; H2H Format Builder — players
                      never pick or change it during match setup.
                    </p>
                  </div>
                  <FileVideo size={17} />
                </div>
                <div className="rules-flow-step">
                  <span className="rules-flow-num">4</span>
                  <div>
                    <strong>Instant confirmation when both players agree</strong>
                    <p>
                      {instantConfirmRule} Conflicting scores immediately open the{' '}
                      {db.rules.disputeEvidenceMins}-minute Dispute Evidence Modal with the{' '}
                      {db.rules.strikeTiers.length}-strike false-report penalty warning.
                    </p>
                  </div>
                  <CheckCircle2 size={17} />
                </div>
                <div className="rules-flow-step">
                  <span className="rules-flow-num">5</span>
                  <div>
                    <strong>Get paid</strong>
                    <p>
                      Prizes post to Available Balance with a separate ledger line for the match
                      prize and the {h2hPctLabel} platform software fee. Withdraw to PayPal or Venmo
                      from your wallet.
                    </p>
                  </div>
                  <ArrowUpRight size={17} />
                </div>
              </div>
              <div className="inline-note">
                <Info size={15} />
                <span>
                  <strong>All tournaments are Win-and-Advance Single-Elimination brackets.</strong>{' '}
                  1v1 Kill-Race rounds (COD: Warzone, Fortnite, Battlefield 6): both players party up in the
                  same lobby (No fill), play one match, and report Your Kills vs. Opponent Kills — higher
                  kills wins and moves on immediately. 2v2 Duo Kill-Race rounds: both duos party up in the
                  same Quads (No fill) lobby, play one match, and report Your Team’s Combined Kills vs.
                  Opposing Team’s Combined Kills — either teammate can submit or confirm the team score,
                  and the higher combined total advances immediately. Sports and 1v1 Gunfight titles run direct
                  1v1 matches. When both sides submit or confirm matching scores, the winner advances with zero
                  countdown wait. If the opponent stays silent, the 10-minute auto-confirm fallback advances the
                  reporting side at 00:00. Conflicting scores open the dispute evidence window.
                </span>
              </div>
            </section>

            <section id="disputes" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">05</span>
                <div>
                  <span className="eyebrow">DISPUTES &amp; EVIDENCE</span>
                  <h2>When the score doesn’t match</h2>
                </div>
                <span className="rules-section-icon">
                  <ShieldAlert size={20} />
                </span>
              </div>
              <p className="rules-lead">
                Disputes protect honest players. If a reported score is wrong or your opponent
                submits a conflicting score, submit evidence inside the{' '}
                <strong>{db.rules.disputeEvidenceMins}-minute dispute window</strong> from the match
                room. A conflicting score opens the Dispute Evidence Modal immediately with the{' '}
                {db.rules.strikeTiers.length}-strike false-report penalty warning. The window starts
                when the dispute uploader opens.
              </p>
              <div className="rules-two-col">
                <div className="rules-subcard">
                  <h3>
                    <Zap size={16} /> Accepted evidence
                  </h3>
                  <ul className="rules-list">
                    <li>Drag-and-drop video clips or screenshots. 720p+ required.</li>
                    <li>Twitch VOD or unlisted YouTube URL with a required timestamp (MM:SS or HH:MM:SS).</li>
                    <li>Evidence must show the final score screen and match context.</li>
                    <li>One clear reason and a short statement of what happened.</li>
                  </ul>
                </div>
                <div className="rules-subcard">
                  <h3>
                    <Clock size={16} /> After you submit
                  </h3>
                  <ol className="rules-number-list">
                    <li>The match moves to Disputed status and prizes are placed on hold.</li>
                    <li>Both players’ evidence and VODs are reviewed within 24 hours.</li>
                    <li>If upheld, the correct result is settled. If voided, entries are refunded.</li>
                    <li>Fair Play decisions are final. False or altered evidence can lead to penalties.</li>
                  </ol>
                </div>
              </div>
              <div className="inline-note amber-note">
                <ShieldAlert size={15} />
                <span>
                  Do not submit a dispute to stall a loss. Abuse of the dispute system lowers your
                  Clean Match / Fair-Play percentage and may suspend your account.
                </span>
              </div>
            </section>

            <section id="fair-play" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">06</span>
                <div>
                  <span className="eyebrow">FAIR PLAY &amp; ANTI-CHEAT</span>
                  <h2>Compete hard. Keep it clean.</h2>
                </div>
                <span className="rules-section-icon">
                  <Scale size={20} />
                </span>
              </div>
              <p className="rules-lead">
                Every opponent’s scouting card includes a Clean Match / Fair-Play %. It reflects
                completed matches without upheld disputes or rule violations. Here is what we never
                tolerate:
              </p>
              <div className="mr-warning-banner" role="note">
                <ShieldAlert size={20} />
                <p>{falseReportWarning(db.rules.strikeTiers)}</p>
              </div>
              <div className="fairplay-grid">
                <div>
                  <Ban size={16} />
                  <span>Quitting early, refusing to finish a started match, or abandoning the lobby</span>
                </div>
                <div>
                  <Ban size={16} />
                  <span>Account sharing, smurfing, boosting, or playing on someone else’s account</span>
                </div>
                <div>
                  <Ban size={16} />
                  <span>Collusion, splitting entry fees to transfer funds, or intentionally losing to transfer funds</span>
                </div>
                <div>
                  <Ban size={16} />
                  <span>Falsifying scores, editing screenshots, or submitting altered VODs</span>
                </div>
                <div>
                  <Ban size={16} />
                  <span>Cheats, exploits, glitch abuse, or unauthorized third-party tools</span>
                </div>
                <div>
                  <Ban size={16} />
                  <span>Harassment, threats, or hateful conduct in match rooms or chat</span>
                </div>
              </div>
              <div className="fairplay-penalties">
                <strong>Penalties may include:</strong> match forfeiture, entry forfeiture, Fair-Play
                score reduction, temporary suspension, or permanent ban. Severe cases may also
                involve withholding prize payments pending review.
              </div>
            </section>

            <section id="faq" className="glass-panel rules-section">
              <div className="rules-section-head">
                <span className="rules-num">07</span>
                <div>
                  <span className="eyebrow">QUICK ANSWERS</span>
                  <h2>Frequently asked questions</h2>
                </div>
                <span className="rules-section-icon">
                  <Info size={20} />
                </span>
              </div>
              <div className="faq-list">
                {faqs.map((item, index) => {
                  const open = openFaq === index;
                  return (
                    <div key={item.q} className={`faq-item ${open ? 'open' : ''}`}>
                      <button
                        type="button"
                        className="faq-q"
                        aria-expanded={open}
                        onClick={() => setOpenFaq(open ? null : index)}
                      >
                        <span>{item.q}</span>
                        <ChevronDown size={18} />
                      </button>
                      {open && <div className="faq-a">{item.a}</div>}
                    </div>
                  );
                })}
              </div>
            </section>

            <div className="rules-sandbox-foot">
              <Info size={15} />
              <span>
                VANTA sandbox demo. No real money, real bank debits, or real withdrawals occur. All
                timers, balances, SR changes, and state eligibility results are simulated.
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
