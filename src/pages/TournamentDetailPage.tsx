import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  BadgeCheck,
  CheckCircle2,
  ChevronRight,
  Clock,
  Crown,
  Hourglass,
  Info,
  KeyRound,
  Lock,
  Medal,
  Percent,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Target,
  Timer,
  Trophy,
  Users,
  Video,
  Wallet,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { emergencyControlsOf, entryPausedNotice } from '../lib/emergency';
import { GeoRestrictionBadge } from '../components/GeoRestrictionBadge';
import { BlindSubmissionModal } from '../components/BlindSubmissionModal';
import { getMyBlindSettlement, type BlindSettlementView } from '../lib/backend';
import {
  DuoCaptainPendingStrip,
  DuoPendingModal,
  DuoRegisterModal,
  TournamentDuoInviteBanner,
} from '../components/TournamentDuoFlow';
import { MODERATE_RISK_LABEL, disclaimerFor, isModerateRisk } from '../data/gameCatalog';
import type {
  BracketMatch,
  DuoInvite,
  SpendSplit,
  Tournament,
  TournamentPayout,
} from '../types';
import { duoInviteSharePct, duoLockedMessage, duoPaymentModeLabel, duoShare } from '../lib/tournamentDuo';
import {
  getTier,
  isEligibleForDivision,
} from '../data/games';
import { getPrizeBreakdown } from '../data/seed';
import { pctLabel, tournamentFinanceFor } from '../lib/fees';
import { prizePoolModeOf } from '../lib/stateCompliance';
import { bucketLabel, splitSentence } from '../lib/monetization';
import { accountBlockReason } from '../lib/penalties';
import { gameHeroArt } from '../lib/platform';
import { isSportsGame } from '../lib/rulebooks';
import {
  gamertagBlockReason,
  gamertagRequirement,
  isValidGamertagInput,
} from '../lib/gamertags';
import {
  bracketEventBadge,
  bracketModeLabel,
  bracketRuleLines,
  isBattleRoyaleGame,
} from '../lib/tournamentRules';
import {
  bracketRoundSub,
  bracketRoundTitle,
  bracketRounds,
  bracketStatusLabel,
  bracketStatusTone,
  freeRewardLabel,
  freeRewardsFor,
  isUserBracketMatch,
} from '../lib/tournamentEngine';
import {
  countdownParts,
  formatWinRate,
  money,
  round2,
} from '../lib/format';
import { useNow } from '../hooks/useNow';
import {
  Avatar,
  Badge,
  Modal,
  ModalClose,
  ProgressBar,
  SrPill,
} from '../components/ui';
import { EntryConfirmModal } from '../components/EntryConfirmModal';
import {
  BackendTournamentEntries,
  type LiveEntrySummary,
} from '../components/BackendTournamentEntries';
import { EntryPaymentNote } from '../components/EntryPaymentNote';
import { DisputeModal } from '../components/DisputeModal';
import { WinReceiptButton } from '../components/WinReceiptButton';
import { MatchChat } from '../components/MatchChat';
import { can } from '../lib/rbac';
import { tournamentRoomKey } from '../lib/chat';

type TabId = 'overview' | 'prize' | 'bracket' | 'players';

const AVATAR_ACCENTS = ['#5b6b84', '#7c8aa5', '#4d7d8f', '#78719a', '#8a6f5c', '#4f7d6e'];

/** Live countdown formatter: mm:ss under an hour, hh:mm:ss above. */
function formatClock(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function paidPlacesSplitPhrase(count: number | undefined): string {
  const places = Math.max(1, count ?? 3);
  return places === 1 ? 'The top paid place splits' : `Top ${places} paid places split`;
}

/* ------------------------------------------------------------------ */
/* Overview tab (bracket-only)                                         */
/* ------------------------------------------------------------------ */

function OverviewTab({ tournament }: { tournament: Tournament }) {
  const { db } = useApp();
  const { settings } = db;
  const windowMins = db.rules.matchExpirationMins;
  const windowHoursLabel = windowMins % 60 === 0 ? `${windowMins / 60} hours` : `${windowMins} minutes`;
  const windowAdjective = windowMins % 60 === 0 ? `${windowMins / 60}-hour` : `${windowMins}-minute`;
  const windowClock = `${String(Math.floor(windowMins / 60)).padStart(2, '0')}:${String(windowMins % 60).padStart(2, '0')}:00`;
  const windowRuleLabel = `${windowHoursLabel} (${windowClock})`;
  const finance = tournamentFinanceFor(tournament, settings);
  const isFree = tournament.entryFee === 0;
  const isFreeReward = isFree && finance.mode !== 'guaranteed';
  const bracketGame = db.games.find((item) => item.id === tournament.game);
  const bracketTagLabel = bracketGame ? gamertagRequirement(bracketGame).label : 'linked gamertag';
  const battleRoyale = isBattleRoyaleGame(tournament.game);
  const isDuo = battleRoyale && tournament.bracketMode === '2v2';
  const playStepTitle = !battleRoyale
    ? 'Play your round — Win & Move On'
    : isDuo
      ? 'Play your 2v2 round — Quads (No fill) lobby'
      : 'Play your 1v1 round — No fill lobby';
  const playStepText = !battleRoyale
    ? 'Direct 1v1 match per round in this Single-Elimination bracket. Whoever wins advances immediately into the next round slot (Round 1 → Quarterfinals → Semifinals → Finals) with zero waiting for slower matches on the other side of the bracket.'
    : isDuo
      ? 'Both duos party up in the same Quads (No fill) lobby and play one match. Report Your Team’s Combined Kills vs. Opposing Team’s Combined Kills — either teammate can submit or confirm the team score. Higher combined team kills wins and advances immediately with zero wait.'
      : 'Both players party up in the same lobby (No fill) and play one match. Report Your Kills vs. Opponent Kills. Higher total kills wins and advances immediately with zero wait.';
  const reportStepText = `Report the score in the match room. The moment both ${isDuo ? 'duos' : 'players'} confirm or submit the same score, the winner advances into the next bracket slot instantly with zero wait. Conflicting scores open the ${db.rules.disputeEvidenceMins}-minute Dispute Evidence Modal. If your opponent never responds, the ${db.rules.scoreConfirmMins}-minute fallback auto-confirms at 00:00 and the winner advances immediately.`;
  const steps = [
    {
      title: 'Lock your spot',
      text: isFree
        ? 'Free entry — $0.00 and no wallet deduction. Your spot appears in the registered list instantly.'
        : `Pay the ${money(tournament.entryFee)} entry. Play Credits are applied first, then Available Cash, and your spot appears in the registered list instantly.`,
    },
    {
      title: playStepTitle,
      text: playStepText,
    },
    {
      title: 'Report the score — instant advancement on agreement',
      text: reportStepText,
    },
    {
      title: 'Keep moving — get rewarded',
      text: finance.mode === 'guaranteed'
        ? `Free entry ($0). No global round stalls. ${paidPlacesSplitPhrase(tournament.prizeSplit?.length)} the guaranteed fixed cash prize pool, auto-released to Available Cash when the bracket final is confirmed.`
        : isFreeReward
          ? 'No global round stalls. Top 3 finishers earn Play Credits, RP and badges, auto-released when the bracket final is confirmed.'
          : `No global round stalls. ${paidPlacesSplitPhrase(tournament.prizeSplit?.length)} the live cash prize pool, auto-released to Available Cash when the bracket final is confirmed.`,
    },
  ];

  return (
    <div className="td-two-col">
      <div className="glass-panel td-panel">
        <span className="eyebrow">EVENT BRIEF</span>
        <h2>How this tournament runs</h2>
        <p className="td-desc">{tournament.description}</p>
        <div className="how-steps">
          {steps.map((step, index) => (
            <div className="how-step" key={step.title}>
              <span className="how-num">{String(index + 1).padStart(2, '0')}</span>
              <div>
                <strong>{step.title}</strong>
                <span>{step.text}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="td-side-col">
        <div className="glass-panel td-panel">
          <span className="eyebrow">RULES &amp; FAIR PLAY</span>
          <h3>Match rules</h3>
          <div className="td-rules-callout">
            <p>
              <strong>Match countdown &amp; 100% refund:</strong> Matches must be played and a score reported
              within <strong>{windowRuleLabel}</strong> of acceptance. If no score is submitted when the{' '}
              {windowAdjective} timer expires, both players automatically receive a{' '}
              <strong>100% full refund</strong> ($0 fee).
            </p>
            <p>
              <strong>Instant confirmation:</strong> When both players report or confirm the same score,
              funds release <strong>instantly</strong> (and tournament winners advance immediately).
              Otherwise, the opponent has <strong>{db.rules.scoreConfirmMins} minutes</strong> to confirm or
              dispute before the score auto-confirms.
            </p>
          </div>
          <ul className="rule-list">
            {tournament.rules
              .filter(
                (rule) =>
                  !rule.startsWith('Matches must be played and a score reported within') &&
                  !rule.startsWith('When both players report or confirm the same score'),
              )
              .map((rule) => (
                <li key={rule}>
                  <CheckCircle2 size={15} />
                  <span>{rule}</span>
                </li>
              ))}
          </ul>
        </div>

        <div className={`glass-panel td-panel fee-card ${finance.mode === 'guaranteed' ? 'guaranteed' : ''}`}>
          <span className="eyebrow">
            {finance.mode === 'guaranteed' ? 'FEE TRANSPARENCY // GUARANTEED FIXED' : 'FEE TRANSPARENCY // LIVE'}
          </span>
          <h3>Where the money goes</h3>
          <div className="fee-rows static">
            <div>
              <dt>
                {finance.mode === 'guaranteed'
                  ? `Entry fee (${finance.entrants} registered × $0.00)`
                  : `Registered entrants (${finance.entrants} × ${money(tournament.entryFee)})`}
              </dt>
              <dd>{money(finance.gross)}</dd>
            </div>
            {finance.mode === 'guaranteed' ? (
              <>
                <div>
                  <dt>Entry collection</dt>
                  <dd>$0.00 — free entry</dd>
                </div>
                <div>
                  <dt>Platform funding for the guaranteed pool</dt>
                  <dd className={finance.platformTopUp > 0 ? 'amber' : ''}>
                    +{money(finance.platformTopUp)}
                  </dd>
                </div>
                <div className="fee-total">
                  <dt>Guaranteed fixed prize pool</dt>
                  <dd>{money(finance.pool)}</dd>
                </div>
              </>
            ) : (
              <>
                <div>
                  <dt>Tournament platform fee ({pctLabel(settings.tournamentFeePct)})</dt>
                  <dd className="amber">−{money(finance.fee)}</dd>
                </div>
                <div className="fee-total">
                  <dt>Live prize pool</dt>
                  <dd>{money(finance.pool)}</dd>
                </div>
              </>
            )}
          </div>
          <p className="fee-note">
            {finance.mode === 'guaranteed'
              ? `Guaranteed Fixed Prize Pool: entry is free ($0), so the platform funds the full ${money(finance.pool)}. The top paid places always receive their share regardless of entrant count.`
              : `Pool = entrants × entry fee × (1 − ${pctLabel(settings.tournamentFeePct)}). It updates live as players register and when the Owner changes the Tournament Platform Fee.`}
          </p>
        </div>

        <div className="glass-panel td-panel td-scoring-card td-bracket-engine-card">
          <span className="eyebrow">TOURNAMENT ENGINE // WIN &amp; MOVE ON</span>
          <h3>{battleRoyale ? (isDuo ? '2v2 Duo Team Kill-Race Bracket' : '1v1 Solo Kill-Race Bracket') : 'Single-Elimination Bracket'}</h3>
          <p className="fee-note">
            {battleRoyale
              ? isDuo
                ? 'Both duos party up in the same Quads (No fill) lobby, play one match, and report combined team kills. Either teammate can submit or confirm. Higher combined kills advances immediately.'
                : 'Both players party up in the same lobby (No fill), play one match, and report kills. Higher total kills advances immediately.'
              : 'Win-and-Advance Single-Elimination bracket. Whoever wins advances immediately into the next round slot with zero waiting for slower matches on the other side of the bracket.'}
          </p>
          <div className="td-scoring-tiers">
            <span>
              <em>Bracket Mode</em>
              <strong>{bracketModeLabel(tournament.bracketMode)}</strong>
            </span>
            <span>
              <em>Format Card</em>
              <strong>{tournament.formatCard ?? (battleRoyale ? (isDuo ? '2v2 Kill Race' : '1v1 Kill Race') : 'Direct 1v1')}</strong>
            </span>
            <span>
              <em>Linked ID</em>
              <strong>{bracketTagLabel}</strong>
            </span>
          </div>
          <p className="fee-note">
            Bracket capacity: up to {tournament.capacity} entrants (starts with all registered teams at the scheduled
            start time; minimum 2). Win-and-Advance elimination only. Link your {bracketTagLabel}{' '}
            before registration — the same gate used by the H2H lobby.
          </p>
        </div>

        <div className="glass-panel td-panel eligibility-card">
          <span className="eligibility-icon">
            <ShieldCheck size={18} />
          </span>
          <div>
            <strong>{tournament.division}</strong>
            <span>
              {tournament.division === 'Open Division'
                ? 'Open to every eligible player with an active account.'
                : `Open to ${tournament.division} players at registration lock.`}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Prize breakdown tab                                                 */
/* ------------------------------------------------------------------ */

function PrizeTab({ tournament }: { tournament: Tournament }) {
  const { db } = useApp();
  const { settings, rules } = db;
  const finance = tournamentFinanceFor(tournament, settings);
  const isFree = tournament.entryFee === 0;
  const isFreeReward = isFree && finance.mode !== 'guaranteed';

  if (isFreeReward) {
    const awards = freeRewardsFor(tournament);
    const podiumOrder = [awards[1], awards[0], awards[2]].filter(Boolean);
    const placeLabel = (place: number) => (place === 1 ? '1st' : place === 2 ? '2nd' : '3rd');
    const clsFor = (place: number) => (place === 1 ? 'place-1' : place === 2 ? 'place-2' : 'place-3');
    return (
      <div className="prize-tab">
        <div className="podium">
          {podiumOrder.map((award) => {
            const Icon = award.place === 1 ? Crown : Medal;
            return (
              <div className={`podium-card ${clsFor(award.place)}`} key={award.place}>
                <span className="podium-icon">
                  <Icon size={award.place === 1 ? 24 : 19} />
                </span>
                <span className="podium-place">{award.label.toUpperCase()}</span>
                <strong className="podium-amount">{award.playCredits} PC</strong>
                <span className="podium-label">
                  {award.rp} RP{award.badge ? ` + "${award.badge}" badge` : ''}
                </span>
                <span className="podium-pct">Free entry · $0.00</span>
              </div>
            );
          })}
        </div>

        <div className="prize-bottom-grid">
          <div className="glass-panel td-panel">
            <span className="eyebrow">FREE TOURNAMENT REWARDS // PLAY CREDITS · RP · BADGES</span>
            <h3>Reward table</h3>
            <div className="payout-table">
              {awards.map((award, index) => (
                <div className="payout-row" key={award.place}>
                  <span className={`payout-rank rank-${index + 1}`}>{placeLabel(award.place)}</span>
                  <div className="payout-copy">
                    <strong>
                      {award.label}
                      {award.badge ? ` · "${award.badge}" badge` : ''}
                    </strong>
                    <span>Play Credits added to wallet · RP added to profile</span>
                  </div>
                  <strong className="payout-amount">
                    {award.playCredits} PC · {award.rp} RP
                  </strong>
                </div>
              ))}
            </div>
            <p className="fee-note">
              Free-entry event — $0.00 entry fee, no cash prize pool and no wallet deduction. Rewards auto-release to
              Play Credits, RP and badges the moment the bracket final is confirmed.
            </p>
          </div>

          <div className="glass-panel td-panel">
            <span className="eyebrow">WIN &amp; MOVE ON // ASYNC BRACKET</span>
            <h3>How this event is timed</h3>
            <div className="pool-math">
              <div>
                <span>Each bracket match</span>
                <strong>{rules.matchExpirationMins} min</strong>
              </div>
              <div>
                <span>Score confirmation fallback</span>
                <strong>{rules.scoreConfirmMins} min</strong>
              </div>
              <div>
                <span>Next round slot on a win</span>
                <strong>Instant</strong>
              </div>
            </div>
            <div className="inline-note">
              <Info size={14} />
              Win-and-Advance Single-Elimination bracket. Whoever wins advances immediately into the next round slot
              — no waiting for slower matches on the other side of the bracket. Rewards release when the Grand Final
              is confirmed.
            </div>
          </div>
        </div>
      </div>
    );
  }

  const slots = getPrizeBreakdown(finance.pool, tournament.prizeSplit);
  const podium = [
    ...(slots[1] ? [{ slot: slots[1], cls: 'place-2', icon: Medal }] : []),
    ...(slots[0] ? [{ slot: slots[0], cls: 'place-1', icon: Crown }] : []),
    ...(slots[2] ? [{ slot: slots[2], cls: 'place-3', icon: Medal }] : []),
  ];

  return (
    <div className="prize-tab">
      <div className={`podium count-${podium.length}`}>
        {podium.map(({ slot, cls, icon: Icon }) => (
          <div className={`podium-card ${cls}`} key={slot.place}>
            <span className="podium-icon">
              <Icon size={cls === 'place-1' ? 24 : 19} />
            </span>
            <span className="podium-place">{slot.place.toUpperCase()} PLACE</span>
            <strong className="podium-amount">{money(slot.amount)}</strong>
            <span className="podium-label">{slot.label}</span>
            <span className="podium-pct">
              {pctLabel(slot.pct * 100)} of {finance.mode === 'guaranteed' ? 'guaranteed pool' : 'prize pool'}
            </span>
          </div>
        ))}
      </div>

      <div className="prize-bottom-grid">
        <div className="glass-panel td-panel">
          <span className="eyebrow">PRIZE TABLE</span>
          <h3>Prize breakdown</h3>
          <div className="payout-table">
            {slots.map((slot, index) => (
              <div className="payout-row" key={slot.place}>
                <span className={`payout-rank rank-${index + 1}`}>{slot.place}</span>
                <div className="payout-copy">
                  <strong>{slot.label}</strong>
                  <span>
                    {pctLabel(slot.pct * 100)} of{' '}
                    {finance.mode === 'guaranteed' ? 'guaranteed fixed prize pool' : 'live prize pool'}
                  </span>
                </div>
                <strong className="payout-amount">{money(slot.amount)}</strong>
              </div>
            ))}
          </div>
          <p className="fee-note">
            Cash prizes auto-release to Available Cash when the bracket final is confirmed. Withdraw from your wallet
            to your linked payout bank account.
          </p>
        </div>

        <div className={`glass-panel td-panel ${finance.mode === 'guaranteed' ? 'guaranteed-pool-card' : ''}`}>
          <span className="eyebrow">
            PRIZE POOL MATH // {finance.mode === 'guaranteed' ? 'GUARANTEED FIXED' : 'DYNAMIC'}
          </span>
          <h3>{finance.mode === 'guaranteed' ? 'Guaranteed pool calculation' : 'Live pool calculation'}</h3>
          <div className="pool-math">
            <div>
              <span>Entry fee</span>
              <strong>{money(tournament.entryFee)}</strong>
            </div>
            <div>
              <span>Registered entrants</span>
              <strong>
                {finance.entrants} of {tournament.capacity} spots
              </strong>
            </div>
            <div>
              <span>Gross entries</span>
              <strong>{money(finance.gross)}</strong>
            </div>
            {finance.mode === 'guaranteed' ? (
              <>
                <div>
                  <span>Entry share after {pctLabel(settings.tournamentFeePct)} fee</span>
                  <strong>{money(finance.dynamicPool)}</strong>
                </div>
                <div className="fee-line">
                  <span>Platform top-up to reach the guarantee</span>
                  <strong>{finance.platformTopUp > 0 ? `+${money(finance.platformTopUp)}` : '$0.00 (covered)'}</strong>
                </div>
                <div className="pool-total">
                  <span>Guaranteed fixed prize pool</span>
                  <strong>{money(finance.pool)}</strong>
                </div>
              </>
            ) : (
              <>
                <div className="fee-line">
                  <span>Tournament platform fee ({pctLabel(settings.tournamentFeePct)})</span>
                  <strong>−{money(finance.fee)}</strong>
                </div>
                <div className="pool-total">
                  <span>Live prize pool</span>
                  <strong>{money(finance.pool)}</strong>
                </div>
              </>
            )}
          </div>
          <div className="inline-note">
            <Info size={14} />
            {finance.mode === 'guaranteed'
              ? `Guaranteed fixed prize pool: the paid places split ${money(finance.pool)} regardless of entrants. The platform covers any shortfall below the guarantee; collected fees above it are retained by the platform.`
              : `Pool = entrants × entry fee × (1 − ${pctLabel(settings.tournamentFeePct)}). It grows with every registration. Changing the Tournament Platform Fee in Platform Settings recalculates this prize pool and the prizes.`}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Bracket tab                                                         */
/* ------------------------------------------------------------------ */

function BracketMatchCard({
  match,
  active,
  isLive,
  now,
  onSelect,
}: {
  match: BracketMatch;
  active: boolean;
  isLive: boolean;
  now: number;
  onSelect: () => void;
}) {
  const hasUser = Boolean(match.playerAIsUser || match.playerBIsUser);
  const label = bracketStatusLabel(match, isLive);
  const tone = bracketStatusTone(match, isLive);
  const scored = match.playerAScore != null && match.playerBScore != null;
  const opensMatchRoom =
    isLive && hasUser && (match.status === 'ready' || match.status === 'awaiting_confirmation' || match.status === 'disputed');
  const aWon = match.status === 'completed' && match.winner === match.playerA;
  const bWon = match.status === 'completed' && match.winner === match.playerB;
  const confirmLeft =
    match.status === 'awaiting_confirmation' && match.confirmationDeadline != null
      ? match.confirmationDeadline - now
      : null;
  return (
    <button
      type="button"
      className={`bracket-match bm-tone-${tone} ${active ? 'active' : ''} ${hasUser ? 'has-user' : ''} ${
        match.placeholder ? 'placeholder' : ''
      } ${match.status === 'completed' ? 'completed' : ''} ${match.status === 'disputed' ? 'disputed' : ''}`}
      onClick={onSelect}
      aria-pressed={active}
      aria-haspopup={opensMatchRoom ? 'dialog' : undefined}
    >
      <span className="bm-head">
        <span>{match.label}</span>
        <em>{match.formatLabel}{match.formatCard ? ` · ${match.formatCard}` : ''}</em>
      </span>
      <span
        className={`bm-player ${match.playerAIsUser ? 'is-user' : ''} ${match.placeholder ? 'tbd' : ''} ${
          aWon ? 'winner' : ''
        }`}
      >
        <span>{match.playerA}</span>
        {match.playerAIsUser && <i>YOU</i>}
        {scored && <b className="bm-score">{match.playerAScore}</b>}
      </span>
      <span className="bm-divider" />
      <span
        className={`bm-player ${match.playerBIsUser ? 'is-user' : ''} ${match.placeholder ? 'tbd' : ''} ${
          bWon ? 'winner' : ''
        }`}
      >
        <span>{match.playerB}</span>
        {match.playerBIsUser && <i>YOU</i>}
        {scored && <b className="bm-score">{match.playerBScore}</b>}
      </span>
      <span className={`bm-status bm-status-${tone}`}>
        {tone === 'ready' && <Zap size={11} />}
        {tone === 'waiting' && <Hourglass size={11} />}
        {match.status === 'awaiting_confirmation' && confirmLeft != null ? (
          <>
            {label} <em>· fallback auto-confirm {formatClock(confirmLeft)}</em>
          </>
        ) : (
          label
        )}
      </span>
    </button>
  );
}

/**
 * Part 3: if the signed-in player has an AI settlement for one of their bracket
 * matches, this surfaces the blind submission / damage tie-breaker / replay
 * modal on the bracket tab. Matches without an AI settlement are unchanged.
 */
function TournamentBlindSettlement({
  tournament,
  candidates,
}: {
  tournament: Tournament;
  candidates: BracketMatch[];
}) {
  const { ready, signedIn, user } = useBackend();
  const [settlement, setSettlement] = useState<BlindSettlementView | null>(null);
  const [open, setOpen] = useState(false);
  const candidateKey = candidates.map((match) => `${match.id}:${match.status}`).join('|');

  useEffect(() => {
    if (!ready || !signedIn || !user?.id || candidates.length === 0) {
      setSettlement(null);
      return undefined;
    }
    let stopped = false;
    const probe = async () => {
      let found: BlindSettlementView | null = null;
      for (const match of candidates.slice(0, 4)) {
        try {
          const next = await getMyBlindSettlement({ tournamentId: tournament.id, tournamentMatchId: match.id });
          if (next) {
            found = next;
            break;
          }
        } catch {
          /* optional AI settlement probe — legacy bracket flow continues */
        }
      }
      if (stopped) return;
      setSettlement((prev) => (JSON.stringify(prev) === JSON.stringify(found) ? prev : found));
    };
    void probe();
    const poll = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') void probe();
    }, 5000);
    return () => {
      stopped = true;
      window.clearInterval(poll);
    };
    // candidateKey captures the bracket id/status set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, signedIn, user?.id, tournament.id, candidateKey]);

  const key = settlement ? `${settlement.settlement_id}:${settlement.round_no}:${settlement.status}` : '';
  useEffect(() => {
    if (!settlement) return;
    if (
      settlement.status === 'BLIND_SUBMISSION' ||
      settlement.status === 'AI_AUTO_SETTLED_GRACE' ||
      settlement.status === 'TIEBREAKER_DAMAGE' ||
      settlement.status === 'OVERTIME_REPLAY'
    ) {
      setOpen(true);
    }
    // key tracks settlement + round + status transitions only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (!settlement) return null;
  const headline =
    settlement.status === 'BLIND_SUBMISSION'
      ? '10:00 BLIND SUBMISSION COUNTDOWN'
      : settlement.status === 'AI_AUTO_SETTLED_GRACE'
        ? '10:00 AI SCORE DISPUTE WINDOW'
      : settlement.status === 'TIEBREAKER_DAMAGE'
        ? 'Total Match Damage tie-breaker open'
        : settlement.status === 'OVERTIME_REPLAY'
          ? 'Overtime replay required'
          : settlement.status === 'DISPUTED'
            ? 'Under staff review — bracket paused'
            : settlement.status === 'COMPLETED'
              ? 'Bracket match settled by AI referee'
              : 'AI referee is tracking this bracket match live';
  return (
    <>
      <div className="be-blind-banner td-blind-banner" aria-label="AI referee bracket settlement">
        <div>
          <span className="be-blind-eyebrow">AI REFEREE · BRACKET SETTLEMENT</span>
          <strong>{headline}</strong>
          <span>
            {settlement.status === 'COMPLETED'
              ? 'Open the settlement panel to see both submissions and the AI reading.'
              : settlement.status === 'DISPUTED'
                ? 'The case is in the staff queue with both submissions, AI reading and evidence.'
                : settlement.status === 'AI_AUTO_SETTLED_GRACE'
                  ? 'Neither player submitted. The AI score is posted for 10:00 — click Dispute AI Score before 00:00 or the match finalizes and pays automatically.'
                  : settlement.status === 'BLIND_SUBMISSION'
                    ? 'Match Ended — Submit Your Score. Scores stay hidden until both players submit or the timer expires.'
                    : 'Active gameplay window — no 10:00 cutoff while LIVE.'}
          </span>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
          {settlement.status === 'BLIND_SUBMISSION'
            ? 'Open Blind Submission'
            : settlement.status === 'AI_AUTO_SETTLED_GRACE'
              ? 'Dispute / View AI Score'
              : settlement.status === 'TIEBREAKER_DAMAGE'
                ? 'Enter Total Damage'
                : settlement.status === 'OVERTIME_REPLAY'
                  ? 'View Overtime Replay'
                  : 'View Settlement'}
        </button>
      </div>
      {open && (
        <BlindSubmissionModal
          settlement={settlement}
          onUpdated={(next) => setSettlement(next)}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function BracketView({
  tournament,
  registered,
  focusMatchId,
}: {
  tournament: Tournament;
  registered: boolean;
  focusMatchId?: string;
}) {
  const {
    db,
    profile,
    viewRole,
    reportBracketScore,
    confirmBracketScore,
    simulateOpponentBracketReport,
    simulateOpponentBracketConfirm,
  } = useApp();
  const now = useNow(1000);
  const isLive = tournament.status === 'live';
  const isStarted = isLive || tournament.status === 'completed';
  const battleRoyale = isBattleRoyaleGame(tournament.game);
  const isDuo = battleRoyale && tournament.bracketMode === '2v2';
  // Sports games can end a game in a tie: the tied score is recorded and both players redo the match.
  const sportsTieRule = isSportsGame(tournament.game);
  const scoreLabels = isDuo
    ? { mine: 'YOUR TEAM COMBINED KILLS', opp: 'OPPOSING TEAM COMBINED KILLS', myPh: '31', oppPh: '24' }
    : battleRoyale
      ? { mine: 'YOUR KILLS', opp: 'OPPONENT KILLS', myPh: '12', oppPh: '8' }
      : { mine: 'YOUR SCORE', opp: 'OPPONENT SCORE', myPh: '2', oppPh: '1' };
  const bracket = tournament.bracket;
  const rounds = bracketRounds(tournament.format, bracket);
  const rules = db.rules;
  const userMatches = bracket.filter((match) => isUserBracketMatch(match));
  const userChampionPayout = tournament.payouts?.find((payout) => payout.isUser && payout.place === 1) ?? null;
  const userActive =
    userMatches.find(
      (match) => isLive && (match.status === 'ready' || match.status === 'awaiting_confirmation' || match.status === 'disputed'),
    ) ?? null;

  const [selectedId, setSelectedId] = useState('');
  const [matchModalOpen, setMatchModalOpen] = useState(false);
  const [myScore, setMyScore] = useState('');
  const [oppScore, setOppScore] = useState('');
  const [actionError, setActionError] = useState('');
  const [tieNotice, setTieNotice] = useState('');
  const [disputeOpen, setDisputeOpen] = useState(false);
  const [disputePrefill, setDisputePrefill] = useState<{ details: string; reason: string } | null>(null);

  const selected = bracket.find((match) => match.id === selectedId) ?? userActive ?? bracket[0];
  const nextOf = (matchId: string): BracketMatch | null =>
    bracket.find(
      (m) =>
        (m.feederA?.matchId === matchId && m.feederA.take === 'winner') ||
        (m.feederB?.matchId === matchId && m.feederB.take === 'winner'),
    ) ?? null;

  const selectedIsUser = selected ? isUserBracketMatch(selected) : false;
  const isStaffMod = can(viewRole, 'chat.moderate');
  const selectedActionable = Boolean(
    selected &&
      (selectedIsUser
        ? (isLive &&
            (selected.status === 'ready' ||
              selected.status === 'awaiting_confirmation' ||
              selected.status === 'disputed')) ||
          (isStarted && selected.status === 'completed')
        : isStaffMod && isStarted && (selected.status === 'disputed' || selected.status === 'completed')),
  );
  const matchModalVisible = matchModalOpen && selectedActionable;
  const userSide: 'A' | 'B' | null = selected ? (selected.playerAIsUser ? 'A' : selected.playerBIsUser ? 'B' : null) : null;
  const userIsA = userSide === 'A';
  const opponentName = selected && userSide ? ((userIsA ? selected.playerB : selected.playerA) ?? '') : '';
  const myReportedScore = selected && userSide ? (userIsA ? selected.playerAScore : selected.playerBScore) : null;
  const oppReportedScore = selected && userSide ? (userIsA ? selected.playerBScore : selected.playerAScore) : null;
  const selectedNext = selected ? nextOf(selected.id) : null;
  const confirmLeft = selected?.confirmationDeadline != null ? selected.confirmationDeadline - now : 0;
  const confirmPct =
    selected?.confirmationDeadline != null && selected.reportedAt != null
      ? Math.max(0, Math.min(100, ((selected.confirmationDeadline - now) / Math.max(1, selected.confirmationDeadline - selected.reportedAt)) * 100))
      : 0;

  const userLastWin = userMatches
    .filter((match) => match.status === 'completed' && match.winnerIsUser)
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))[0];
  const userNextAfterWin = userLastWin ? nextOf(userLastWin.id) : null;
  const userWaitingSlot = userMatches.some(
    (match) => match.status === 'waiting' && (match.playerAIsUser || match.playerBIsUser),
  );
  const userWaiting = isStarted && !userActive && (userNextAfterWin?.status === 'waiting' || userWaitingSlot);
  const userEntry = tournament.registeredPlayers.find((player) => player.isUser);
  const userPayout =
    tournament.payouts?.find((payout) => payout.isUser || payout.username === userEntry?.username) ?? null;
  const payoutNote = (payout: TournamentPayout): string => {
    if (payout.bucket !== 'available_cash') {
      return `${payout.playCredits ?? 0} Play Credits, ${payout.rp ?? 0} RP${payout.badge ? ` and the "${payout.badge}" badge were added.` : ' were added.'}`;
    }
    if (!payout.split) return `${money(payout.amount)} was added to Available Cash.`;
    return payout.split.teammateAmount > 0
      ? `${money(payout.split.captainAmount)} Captain share (${payout.split.captainSharePct}%) was added to Available Cash and ${money(payout.split.teammateAmount)} (${payout.split.teammateSharePct}%) was added to ${payout.split.teammateUsername}'s wallet.`
      : `${money(payout.split.captainAmount)} was added to Available Cash. ${payout.split.teammateUsername}'s accepted share was ${payout.split.teammateSharePct}% (${money(payout.split.teammateAmount)}).`;
  };
  const isUserChampion =
    isStarted &&
    Boolean(tournament.champion) &&
    (tournament.champion === profile.username || tournament.champion === userEntry?.username);
  const scheduledSeed = userMatches.find((match) => !match.feederA && !match.feederB);

  const selectMatch = (id: string) => {
    setSelectedId(id);
    setMatchModalOpen(false);
    setMyScore('');
    setOppScore('');
    setActionError('');
    setDisputeOpen(false);
    setDisputePrefill(null);
  };

  /** Clicking your live bracket card opens its match room pop-up; other cards show details only. */
  const openMatchRoom = (id: string) => {
    const match = bracket.find((item) => item.id === id);
    selectMatch(id);
    if (!match) return;
    const canOpen = isUserBracketMatch(match)
      ? (isLive &&
          (match.status === 'ready' ||
            match.status === 'awaiting_confirmation' ||
            match.status === 'disputed')) ||
        (isStarted && match.status === 'completed')
      : isStaffMod && isStarted && (match.status === 'disputed' || match.status === 'completed');
    if (canOpen) {
      setTieNotice('');
      setMatchModalOpen(true);
    }
  };

  useEffect(() => {
    if (focusMatchId) openMatchRoom(focusMatchId);
    // Only run when the deep-link target changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusMatchId]);

  const closeMatchRoom = () => {
    setMatchModalOpen(false);
    setTieNotice('');
  };

  /** Conflicting score → immediately open the 10-minute Dispute Evidence Modal. */
  const openConflictDispute = (mine: number, opp: number) => {
    setActionError('');
    setMatchModalOpen(false);
    setDisputePrefill({
      reason: 'Opponent score misreported',
      details: `I disagree with the reported score. I entered ${mine}–${opp} (${profile.username}–${opponentName}) while ${opponentName} reported ${oppReportedScore ?? '—'}–${myReportedScore ?? '—'}. Please review the match footage.`,
    });
    setDisputeOpen(true);
  };

  const openDisputeModal = () => {
    setActionError('');
    setMatchModalOpen(false);
    setDisputePrefill(null);
    setDisputeOpen(true);
  };

  const handleReport = () => {
    if (!selected) return;
    setActionError('');
    setTieNotice('');
    if (myScore === '' || oppScore === '') {
      setActionError('Enter both scores before reporting.');
      return;
    }
    const mine = Number(myScore);
    const opp = Number(oppScore);
    const result = reportBracketScore(tournament.id, selected.id, mine, opp);
    if (!result.ok) {
      if (result.conflict) {
        openConflictDispute(mine, opp);
        return;
      }
      setActionError(result.error ?? 'Could not report the score.');
      return;
    }
    setMyScore('');
    setOppScore('');
    if (result.tie) {
      // Sports game tie recorded: keep the match room open for the redo.
      setTieNotice(
        `Tied score ${mine}–${opp} recorded. Games cannot end in a tie — redo the match, then report the new final score.`,
      );
      return;
    }
    setMatchModalOpen(false);
  };

  const handleSimOpponentReport = () => {
    if (!selected) return;
    setActionError('');
    const result = simulateOpponentBracketReport(tournament.id, selected.id);
    if (!result.ok) setActionError(result.error ?? 'Could not simulate the opponent report.');
  };

  const handleConfirm = () => {
    if (!selected) return;
    setActionError('');
    const result = confirmBracketScore(tournament.id, selected.id);
    if (!result.ok) {
      setActionError(result.error ?? 'Could not confirm the score.');
      return;
    }
    setMyScore('');
    setOppScore('');
    setMatchModalOpen(false);
  };

  const handleSimOpponentConfirm = () => {
    if (!selected) return;
    setActionError('');
    const result = simulateOpponentBracketConfirm(tournament.id, selected.id);
    if (!result.ok) {
      setActionError(result.error ?? 'Could not simulate the opponent confirmation.');
      return;
    }
    setMyScore('');
    setOppScore('');
    setMatchModalOpen(false);
  };

  return (
    <div className="bracket-tab">
      <div className="bracket-topline">
        <div>
          <span className="eyebrow">
            {isLive ? 'LIVE BRACKET // ASYNC ADVANCEMENT — KEEP MOVING' : 'PROJECTED BRACKET // SEEDED BY SKILL RATING'}
          </span>
          <h3>
            {battleRoyale
              ? isDuo
                ? 'Win-and-Advance Bracket · 2v2 Duo Team Kill Race'
                : 'Win-and-Advance Bracket · 1v1 Solo Kill Race'
              : 'Win-and-Advance Bracket · Single Elimination'}
          </h3>
          <p>
            {battleRoyale
              ? isDuo
                ? `2v2 Duo Team Kill-Race: both duos party up in the same Quads (No fill) lobby and play one match. Report Your Team's Combined Kills vs. Opposing Team's Combined Kills — either teammate can submit or confirm the team score. Higher combined team kills wins and advances immediately with zero wait. A silent-opponent fallback auto-confirms after ${rules.scoreConfirmMins} minutes at 00:00; conflicting scores open a ${rules.disputeEvidenceMins}-minute dispute evidence window.`
                : `1v1 Solo Kill-Race: both players party up in the same lobby (No fill) and play one match. Report Your Kills vs. Opponent Kills — higher total kills wins and advances immediately with zero wait. A silent-opponent fallback auto-confirms after ${rules.scoreConfirmMins} minutes at 00:00; conflicting scores open a ${rules.disputeEvidenceMins}-minute dispute evidence window.`
              : isLive
                ? `Win & Move On: one direct 1v1 match per round. Confirm or submit the matching score and the winner advances immediately into the next round slot with zero countdown wait — no waiting for slower matches on the other side of the bracket. A silent-opponent fallback auto-confirms after ${rules.scoreConfirmMins} minutes and advances the winner immediately; conflicting scores open a ${rules.disputeEvidenceMins}-minute dispute evidence window. Your next-round match room unlocks as soon as your next opponent is decided.`
                : 'The bracket locks and is seeded from the final registered field when registration closes. Single elimination runs asynchronously: every winner advances immediately into the next round slot, with zero waiting for slower matches on the other side of the bracket.'}
          </p>
        </div>
        {tournament.status === 'completed' ? (
          <Badge tone="neutral">
            <CheckCircle2 size={11} /> COMPLETED
          </Badge>
        ) : isLive ? (
          <Badge tone={rules.asyncBracketAdvancement ? 'emerald' : 'amber'}>
            <Zap size={11} /> {rules.asyncBracketAdvancement ? 'ASYNC ADVANCEMENT ON' : 'ROUND-LOCKED MODE'}
          </Badge>
        ) : (
          <Badge tone="amber">
            <Lock size={11} /> LOCKS AT REGISTRATION CLOSE
          </Badge>
        )}
      </div>

      <TournamentBlindSettlement tournament={tournament} candidates={userMatches} />

      {tournament.champion && (
        <div className="bracket-champion glass-panel">
          <span className="bracket-champion-icon">
            <Crown size={22} />
          </span>
          <div>
            <span className="eyebrow">BRACKET COMPLETE // REWARDS RELEASED</span>
            <strong>{tournament.champion} is the champion</strong>
            <span>
              Runner-up: {tournament.runnerUp ?? '—'} · 3rd: {tournament.thirdPlace ?? '—'}
            </span>
            {tournament.payouts && tournament.payouts.length > 0 && (
              <div className="bracket-payouts">
                {tournament.payouts.map((payout) => (
                  <span key={`${payout.place}-${payout.username}`}>
                    <em>#{payout.place}</em> {payout.username} ·{' '}
                    {payout.bucket === 'available_cash'
                      ? money(payout.amount)
                      : `${payout.playCredits ?? 0} PC · ${payout.rp ?? 0} RP${payout.badge ? ` · ${payout.badge}` : ''}`}
                    {payout.split && (
                      <>
                        {' '}
                        · Captain {payout.split.captainUsername} {payout.split.captainSharePct}%{' '}
                        {money(payout.split.captainAmount)} / Teammate {payout.split.teammateUsername}{' '}
                        {payout.split.teammateSharePct}% {money(payout.split.teammateAmount)}
                      </>
                    )}
                  </span>
                ))}
              </div>
            )}
            {userChampionPayout && tournament.entryFee > 0 && (
              <div className="pp-receipt-row wr-champion-receipt">
                <WinReceiptButton compact matchId={`tour:${tournament.id}`} />
              </div>
            )}
          </div>
        </div>
      )}

      {registered && (
        <div className={`bracket-you-note ${userActive ? 'live' : ''}`}>
          <BadgeCheck size={17} />
          {!isStarted ? (
            <span>
              {scheduledSeed ? (
                <>
                  You are seeded into <strong>{scheduledSeed.label}</strong>. Seeding is finalised when registration
                  closes.
                </>
              ) : (
                <>You are registered. You will be seeded into the bracket when registration closes.</>
              )}
            </span>
          ) : userActive ? (
            userActive.status === 'ready' && !userActive.reportedBy ? (
              <span>
                <strong>Ready Now — Play Next Round.</strong> You face{' '}
                <strong>{userActive.playerAIsUser ? userActive.playerB : userActive.playerA}</strong> in{' '}
                {userActive.round} ({userActive.label}).{' '}
                <button type="button" className="bm-link" onClick={() => openMatchRoom(userActive.id)}>
                  Open Match Room
                </button>
              </span>
            ) : userActive.status === 'awaiting_confirmation' ? (
              <span>
                {userActive.confirmationDeadline == null ? (
                  <>
                    <strong>In Progress — fallback timer paused by a conflicting score.</strong> Open the match room to
                    submit dispute evidence or Confirm Score — no auto-confirm runs while the conflict is unresolved.{' '}
                  </>
                ) : userActive.reportedBy === (userActive.playerAIsUser ? 'A' : 'B') ? (
                  <>
                    You reported a score in {userActive.label}. Waiting on{' '}
                    {userActive.playerAIsUser ? userActive.playerB : userActive.playerA} — if they confirm or
                    submit the same score you advance instantly. Silent-opponent fallback auto-confirms in{' '}
                    <strong className="mono">{formatClock(userActive.confirmationDeadline - now)}</strong>{' '}
                    and the winner advances immediately.{' '}
                  </>
                ) : (
                  <>
                    <strong>In Progress — score reported by your opponent.</strong> Confirm Score or submit the
                    matching score to advance the winner instantly — or dispute with evidence before 00:00.
                    Fallback auto-confirm in{' '}
                    <strong className="mono">{formatClock(userActive.confirmationDeadline - now)}</strong>.{' '}
                  </>
                )}
                <button type="button" className="bm-link" onClick={() => openMatchRoom(userActive.id)}>
                  Open Match Room
                </button>
              </span>
            ) : (
              <span>
                <strong>In Progress — dispute under review.</strong> Staff will award the winner or reset the match
                for a replay.{' '}
                <button type="button" className="bm-link" onClick={() => openMatchRoom(userActive.id)}>
                  View Dispute
                </button>
              </span>
            )
          ) : isUserChampion ? (
            <span>
              <strong>Champion!</strong> You won {tournament.title}.{' '}
              {userPayout ? payoutNote(userPayout) : 'Rewards released.'}
            </span>
          ) : userWaiting ? (
            <span>
              <strong>You advanced!</strong> Your winner slot is already filled in the next round. Your next match room
              unlocks as soon as your next opponent is decided — slower matches on the other side of the bracket never
              hold you up.
            </span>
          ) : tournament.status === 'completed' ? (
            <span>
              Bracket complete — <strong>{tournament.champion}</strong> is the champion.{' '}
              {userPayout ? (
                <>
                  You finished <strong>#{userPayout.place}</strong>. {payoutNote(userPayout)}
                </>
              ) : (
                'Final standings and rewards are released.'
              )}
            </span>
          ) : (
            <span>
              You were eliminated from this bracket. Stay tuned — final standings and rewards auto-release when the
              bracket completes.
            </span>
          )}
        </div>
      )}

      <div className="bracket-scroll">
        <div
          className="bracket-board"
          style={{
            gridTemplateColumns: `repeat(${rounds.length}, minmax(210px, 1fr))`,
            minWidth: `${Math.max(820, rounds.length * 232)}px`,
          }}
        >
          {rounds.map((roundKey, roundIndex) => {
            const meta = { title: bracketRoundTitle(roundKey), sub: bracketRoundSub(roundKey) };
            const matches = bracket.filter((match) => match.round === roundKey);
            return (
              <div className="bracket-round" key={roundKey}>
                <div className="bracket-round-head">
                  <span className="bracket-round-num">{String(roundIndex + 1).padStart(2, '0')}</span>
                  <div>
                    <strong>{meta.title}</strong>
                    <em>{meta.sub}</em>
                  </div>
                </div>
                <div className="bracket-round-matches">
                  {matches.map((match) => (
                    <BracketMatchCard
                      key={match.id}
                      match={match}
                      isLive={isLive}
                      now={now}
                      active={selected?.id === match.id}
                      onSelect={() => openMatchRoom(match.id)}
                    />
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <span className="bracket-scroll-hint">Swipe sideways to explore the bracket →</span>

      {selected && (
        <div className="bracket-detail glass-panel">
          <div className="bracket-detail-main">
            <span className="eyebrow">
              MATCHUP DETAIL // {selected.round.toUpperCase()} · {bracketStatusLabel(selected, isLive).toUpperCase()}
            </span>
            <h3>
              {selected.playerA}
              {selected.playerAScore != null && selected.playerBScore != null ? (
                <>
                  {' '}
                  <em>
                    {selected.playerAScore}–{selected.playerBScore}
                  </em>{' '}
                </>
              ) : (
                <>
                  {' '}
                  <em>vs</em>{' '}
                </>
              )}
              {selected.playerB}
            </h3>
            <p>
              {selected.placeholder || selected.status === 'waiting'
                ? 'Waiting on Feeder Match — a winner advances into this next-round slot immediately. The match unlocks as soon as this matchup\u2019s opponent is decided; slower matches on the other side of the bracket never hold it up.'
                : selected.status === 'completed'
                  ? `${selected.winner} won this match. ${
                      selectedNext
                        ? `Advanced to ${selectedNext.round} (${selectedNext.label}) — ${
                            selectedNext.status === 'ready'
                              ? 'that match room is unlocked and the countdown has started.'
                              : selectedNext.status === 'waiting'
                                ? 'waiting on the other feeder match.'
                                : 'that match is already underway.'
                          }`
                        : 'Tournament complete — rewards released.'
                    }`
                  : selected.status === 'disputed'
                    ? 'In Progress — frozen for staff dispute review. Staff can award the winner or void the result and reset this match room for a replay.'
                    : isLive
                      ? isUserBracketMatch(selected)
                        ? `${bracketStatusLabel(selected, true)} — click your match card to open the match room.`
                        : 'In Progress — this match is live. The winner advances into the next slot as soon as the result is confirmed.'
                      : 'Projected from current Skill Ratings. Seeding locks when registration closes.'}
            </p>
          </div>
          <div className="bracket-detail-meta">
            <div>
              <span>SERIES</span>
              <strong>{selected.formatLabel}</strong>
            </div>
            {selected.formatCard && (
              <div>
                <span>FORMAT CARD</span>
                <strong>{selected.formatCard}</strong>
              </div>
            )}
            <div>
              <span>STATUS</span>
              <strong>{bracketStatusLabel(selected, isLive)}</strong>
            </div>
            {selected.status === 'awaiting_confirmation' ? (
              <div>
                <span>{selected.confirmationDeadline == null ? 'FALLBACK TIMER' : 'AUTO-CONFIRM'}</span>
                <strong className="mono">
                  {selected.confirmationDeadline == null ? 'PAUSED' : formatClock(confirmLeft)}
                </strong>
              </div>
            ) : (
              <div>
                <span>NEXT SLOT</span>
                <strong>{selectedNext ? `${selectedNext.round} · ${selectedNext.label}` : 'Champion'}</strong>
              </div>
            )}
            <div>
              <span>LOBBY</span>
              <strong>{battleRoyale ? (isDuo ? 'Quads (No fill)' : 'No Fill') : 'Private Match'}</strong>
            </div>
          </div>
        </div>
      )}

      <Modal
        open={matchModalVisible}
        onClose={closeMatchRoom}
        size="md"
        labelledBy="bracket-match-modal-title"
        className="bracket-match-modal"
      >
        {selected && (
          <>
            <div className={`modal-head bm-modal-head ${selected.status === 'disputed' ? 'bm-modal-head-dispute' : ''}`}>
              <div>
                <span className="eyebrow">
                  <Swords size={12} /> {isStaffMod && !selectedIsUser ? 'ADMIN ROOM REVIEW' : 'YOUR MATCH ROOM'} //{' '}
                  {selected.round.toUpperCase()} · {selected.label}
                </span>
                <h2 id="bracket-match-modal-title" className="bm-modal-title">
                  {selected.playerA} <em>vs</em> {selected.playerB}
                </h2>
                <p className="bm-modal-sub">
                  {tournament.title} · {selected.formatLabel}
                  {selected.formatCard ? ` · ${selected.formatCard}` : ''}
                </p>
              </div>
              <ModalClose onClose={closeMatchRoom} label="Back to bracket" />
            </div>
            <div className={`modal-body bm-modal-body ${selected.status === 'disputed' ? 'bm-modal-dispute-body' : ''}`}>
          {selected.status === 'ready' && (
            <>
              <div className="bm-room-head">
                <span className="eyebrow">REPORT YOUR SCORE // {selected.label} · {selected.round.toUpperCase()}</span>
                <span>
                  {sportsTieRule && (
                    <>
                      <b>Games cannot end in a tie.</b> If the game ends tied, report the tied score to
                      record the tie and redo the match, then report the new final score.{' '}
                    </>
                  )}
                  {battleRoyale
                    ? isDuo
                      ? 'Both duos party up in the same Quads (No fill) lobby and play one match. Report your combined team kills vs. the opposing duo. Either teammate can submit or confirm the team score. '
                      : 'Both players party up in the same lobby (No fill) and play one match. Report your kills vs. opponent kills. '
                    : 'Report the final score. '}
                  If {opponentName} confirms or submits the matching score, the winner advances instantly with zero wait.
                  Otherwise the silent-opponent fallback auto-confirms at {rules.scoreConfirmMins}:00 and the winner
                  advances immediately. Conflicting scores open the {rules.disputeEvidenceMins}-minute Dispute Evidence
                  Modal.
                </span>
              </div>
              {sportsTieRule && selected.tieRedo && (
                <div className="bm-dispute-note tie-redo-note" role="status">
                  <RotateCcw size={14} />{' '}
                  <strong>
                    Tie reported {selected.tieRedo.playerAScore}–{selected.tieRedo.playerBScore} — redo the match.
                  </strong>{' '}
                  Games cannot end in a tie. Play the match again, then report the new final score.
                </div>
              )}
              <div className="bm-score-grid">
                <label className="td-field">
                  <span>{scoreLabels.mine} ({userIsA ? selected.playerA : selected.playerB})</span>
                  <input
                    className="field-input"
                    inputMode="numeric"
                    value={myScore}
                    onChange={(event) => setMyScore(event.target.value.replace(/[^0-9]/g, ''))}
                    placeholder={scoreLabels.myPh}
                  />
                </label>
                <label className="td-field">
                  <span>{scoreLabels.opp} ({opponentName})</span>
                  <input
                    className="field-input"
                    inputMode="numeric"
                    value={oppScore}
                    onChange={(event) => setOppScore(event.target.value.replace(/[^0-9]/g, ''))}
                    placeholder={scoreLabels.oppPh}
                  />
                </label>
              </div>
              <div className="bm-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={handleReport}>
                  <Zap size={14} /> Report Score
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={handleSimOpponentReport}>
                  <Users size={14} /> Simulate Opponent Report
                </button>
              </div>
            </>
          )}

          {selected.status === 'awaiting_confirmation' && (
            <>
              <div className="bm-room-head">
                <span className="eyebrow">SCORE REPORTED // {selected.label}</span>
                {selected.reportedBy === userSide ? (
                  <>
                    <strong>
                      You reported {myReportedScore}–{oppReportedScore} vs {opponentName}
                    </strong>
                    <span>
                      {selected.confirmationDeadline == null ? (
                        <>
                          Fallback timer paused while the conflicting score is resolved. Confirm Score settles
                          instantly; dispute evidence stays open for {rules.disputeEvidenceMins} minutes.
                        </>
                      ) : (
                        <>
                          If {opponentName} confirms or submits the same score, the winner advances instantly with
                          zero wait. Silent-opponent fallback auto-confirms in{' '}
                          <b className="mono">{formatClock(confirmLeft)}</b> — then the winner advances immediately.
                        </>
                      )}
                    </span>
                  </>
                ) : (
                  <>
                    <strong>
                      {opponentName} reported {oppReportedScore}–{myReportedScore}
                    </strong>
                    <span>
                      Confirm Score or submit the matching score to advance the winner instantly with zero wait.
                      A conflicting score opens the {rules.disputeEvidenceMins}-minute Dispute Evidence Modal.{' '}
                      {selected.confirmationDeadline == null ? (
                        'Fallback timer is paused while the conflict is resolved.'
                      ) : (
                        <>
                          If you do nothing, the fallback auto-confirms in{' '}
                          <b className="mono">{formatClock(confirmLeft)}</b>.
                        </>
                      )}
                    </span>
                  </>
                )}
              </div>
              <ProgressBar value={confirmPct} tone={confirmPct <= 25 ? 'amber' : 'cyan'} height={6} glow />
              {selected.reportedBy !== userSide && (
                <div className="bm-score-grid">
                  <label className="td-field">
                    <span>{scoreLabels.mine} ({userIsA ? selected.playerA : selected.playerB})</span>
                    <input
                      className="field-input"
                      inputMode="numeric"
                      value={myScore}
                      onChange={(event) => setMyScore(event.target.value.replace(/[^0-9]/g, ''))}
                      placeholder={String(myReportedScore ?? 0)}
                    />
                  </label>
                  <label className="td-field">
                    <span>{scoreLabels.opp} ({opponentName})</span>
                    <input
                      className="field-input"
                      inputMode="numeric"
                      value={oppScore}
                      onChange={(event) => setOppScore(event.target.value.replace(/[^0-9]/g, ''))}
                      placeholder={String(oppReportedScore ?? 0)}
                    />
                  </label>
                </div>
              )}
              <div className="bm-actions">
                {selected.reportedBy === userSide ? (
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleSimOpponentConfirm}>
                    <CheckCircle2 size={14} /> Simulate Opponent Confirms Score (Instant Release)
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={handleReport}
                      disabled={myScore === '' || oppScore === ''}
                    >
                      <ShieldCheck size={14} /> Submit Matching Score
                    </button>
                    <button type="button" className="btn btn-primary btn-sm" onClick={handleConfirm}>
                      <CheckCircle2 size={14} /> Confirm Score
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={openDisputeModal}>
                      <ShieldAlert size={14} /> Counter / Dispute Score
                    </button>
                  </>
                )}
              </div>
              {selected.reportedBy !== userSide && (
                <span className="bm-dispute-note">
                  Exact matching score = instant settlement &amp; bracket advance. Different score = conflict →{' '}
                  {rules.disputeEvidenceMins}-minute Dispute Evidence Modal with evidence upload and the 3-strike
                  false-report warning. Doing nothing lets the 00:00 fallback auto-confirm.
                </span>
              )}
            </>
          )}

          {selected.status === 'disputed' && (
            <div className="bm-room-head">
              <span className="eyebrow">MATCH FROZEN // DISPUTE UNDER REVIEW</span>
              <strong>
                {selected.playerA} vs {selected.playerB} — reported {selected.playerAScore}–{selected.playerBScore}
              </strong>
              <span>
                Reason: “{selected.disputeReason}”. Staff will award the winner or void the result and reset this match
                room for a replay. Final rewards are held while any dispute is open.
              </span>
            </div>
          )}

          {selected.status === 'completed' && (
            <div className="bm-room-head">
              <span className="eyebrow">MATCH COMPLETE // CHAT READ-ONLY</span>
              <strong>
                {selected.playerA} {selected.playerAScore}–{selected.playerBScore} {selected.playerB} · Winner:{' '}
                {selected.winner}
              </strong>
              <span>
                This bracket round has ended. Private match chat is locked and kept as permanent dispute
                evidence.
              </span>
            </div>
          )}

          <div className="bm-chat-wrap">
            <MatchChat roomKey={tournamentRoomKey(tournament.id, selected.id)} variant="modal" />
          </div>

          {actionError && (
            <p className="td-submit-error" role="alert">
              {actionError}
            </p>
          )}
          {tieNotice && (
            <p className="bm-dispute-note tie-redo-note" role="status">
              {tieNotice}
            </p>
          )}
          <div className="bm-modal-foot">
            <button type="button" className="btn btn-ghost btn-sm" onClick={closeMatchRoom}>
              <ArrowLeft size={14} /> Back to bracket
            </button>
          </div>
            </div>
          </>
        )}
      </Modal>

      {selected && (
        <DisputeModal
          open={disputeOpen && selectedIsUser && (selected.status === 'awaiting_confirmation' || selected.status === 'disputed')}
          matchId={selected.id}
          matchLabel={`${tournament.title} · ${selected.round} (${selected.label}) · ${selected.playerA} vs ${selected.playerB}`}
          bracket={{ tournamentId: tournament.id, matchId: selected.id }}
          initialDetails={disputePrefill?.details}
          initialReason={disputePrefill?.reason}
          onClose={() => {
            setDisputeOpen(false);
            setDisputePrefill(null);
          }}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Registered players tab                                              */
/* ------------------------------------------------------------------ */

function PlayersTab({ tournament, registered }: { tournament: Tournament; registered: boolean }) {
  const { db, profile } = useApp();
  const now = useNow(1000);
  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);

  const isDuo = tournament.bracketMode === '2v2';
  const userRow = tournament.registeredPlayers.find((player) => player.isUser);
  const pendingInvites = isDuo
    ? db.duoInvites.filter((invite) => invite.tournamentId === tournament.id && invite.status === 'pending')
    : [];
  const myPendingInvite = pendingInvites.find((invite) => invite.captainId === profile.id) ?? null;

  const players = useMemo(() => {
    return [...tournament.registeredPlayers].sort((a, b) => {
      if (Boolean(a.isUser) !== Boolean(b.isUser)) return a.isUser ? -1 : 1;
      return b.sr - a.sr;
    });
  }, [tournament.registeredPlayers]);

  const normalized = query.trim().toLowerCase();
  const filtered = normalized
    ? players.filter((player) => player.username.toLowerCase().includes(normalized))
    : players;
  const visible = normalized || showAll ? filtered : filtered.slice(0, 12);
  const filled = tournament.registeredPlayers.length;

  return (
    <div className="glass-panel players-panel">
      <div className="players-head">
        <div>
          <span className="eyebrow">{isDuo ? 'REGISTERED TEAMS' : 'REGISTERED PLAYERS'}</span>
          <h3>
            {filled} of {tournament.capacity} {isDuo ? 'team spots' : 'spots'} filled
          </h3>
          <p>
            {tournament.capacity - filled} {isDuo ? 'team spots' : 'spots'} remain.{' '}
            {isDuo ? 'Confirmed duos are seeded by team Skill Rating.' : 'Seeding is ordered by Skill Rating.'}
          </p>
        </div>
        <label className="players-search">
          <Search size={15} />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={isDuo ? 'Search teams' : 'Search players'}
            aria-label={isDuo ? 'Search registered teams' : 'Search registered players'}
          />
        </label>
      </div>

      {registered && (
        <div className="players-you-note">
          <BadgeCheck size={16} />
          {userRow?.duo
            ? `Your team spot is locked. @${userRow.duo.captainUsername} & @${userRow.duo.teammateUsername} are pinned to the top of the list.`
            : 'Your spot is locked. Your row is pinned to the top of the list.'}
        </div>
      )}

      {myPendingInvite && !registered && (
        <div className="players-you-note is-pending">
          <Hourglass size={16} />
          Invite Sent to @{myPendingInvite.teammateUsername} — awaiting partner acceptance. Your duo is under
          Pending Invites only and is not in the bracket or confirmed teams list yet.
        </div>
      )}

      {pendingInvites.length > 0 && (
        <div className="players-pending">
          <div className="players-pending-head">
            <span className="eyebrow">
              <Hourglass size={13} /> PENDING INVITES · NOT IN BRACKET YET
            </span>
            <span>
              {pendingInvites.length} awaiting partner acceptance
            </span>
          </div>
          {pendingInvites.map((invite) => {
            const exp = countdownParts(invite.expiresAt, now);
            return (
              <div className="players-pending-row" key={invite.id}>
                <Avatar name={invite.captainUsername} accent="#ffb020" size={32} />
                <div className="players-pending-main">
                  <strong>
                    {invite.captainUsername} &amp; {invite.teammateUsername}
                  </strong>
                  <span>
                    Invite Sent to @{invite.teammateUsername} · {duoPaymentModeLabel(invite.paymentMode)} ·{' '}
                    {money(invite.captainDue)} held in escrow
                    {invite.paymentMode === 'split_entry' && invite.teammateDue > 0
                      ? ` + ${money(invite.teammateDue)} on accept`
                      : ` · teammate ${duoInviteSharePct(invite)}% prize share (acceptance required)`}{' '}
                    · expires in {exp.expired ? 'moments' : exp.clock}
                  </span>
                </div>
                <span className="status-pill amber">
                  <span className="status-dot" /> AWAITING PARTNER
                </span>
              </div>
            );
          })}
          <p className="players-pending-note">
            <Info size={13} /> Pending duos are not in the bracket and do not count toward the confirmed{' '}
            {tournament.capacity} team spots. A spot locks only when the invited partner accepts.
          </p>
        </div>
      )}

      <div className="players-table">
        <div className="players-row players-row-head">
          <span>#</span>
          <span>{isDuo ? 'TEAM' : 'PLAYER'}</span>
          <span>SKILL RATING</span>
          <span>RECORD</span>
          <span>WIN RATE</span>
          <span>STATUS</span>
        </div>
        {visible.map((player, index) => (
          <div className={`players-row ${player.isUser ? 'is-user' : ''}`} key={player.username}>
            <span className="player-rank">{String(index + 1).padStart(2, '0')}</span>
            <div className="player-cell">
              <Avatar
                name={player.username}
                accent={player.isUser ? '#ff4655' : AVATAR_ACCENTS[index % AVATAR_ACCENTS.length]}
                size={34}
              />
              <div>
                <strong>
                  {player.username}
                  {player.isUser && <span className="you-tag">YOU</span>}
                </strong>
                <span>
                  {player.duo
                    ? `Locked duo · @${player.duo.captainUsername} + @${player.duo.teammateUsername}`
                    : player.playerId
                      ? 'Verified competitor'
                      : 'Arena member'}
                </span>
              </div>
            </div>
            <span>
              <SrPill sr={player.sr} />
            </span>
            <span className="mono">
              {player.wins}W – {player.losses}L
            </span>
            <span className="mono">{formatWinRate(player.wins, player.losses)}</span>
            <span>
              <span className={`status-pill ${player.isUser ? 'emerald' : 'neutral'}`}>
                <span className="status-dot" />
                {player.isUser ? 'SPOT LOCKED' : 'REGISTERED'}
              </span>
            </span>
          </div>
        ))}
      </div>

      {filtered.length === 0 && (
        <div className="players-empty">
          <Target size={22} />
          <span>
            No registered {isDuo ? 'teams' : 'players'} match “{query}”.
          </span>
        </div>
      )}

      {!normalized && filtered.length > 12 && (
        <div className="players-more-row">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowAll((prev) => !prev)}>
            {showAll ? 'Show fewer players' : `Show all ${filtered.length} players`}
            <ChevronRight size={15} className={showAll ? 'rotate-90' : ''} />
          </button>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Tournament HUD: live Win-and-Advance bracket status                  */
/* ------------------------------------------------------------------ */

function TournamentHud({ tournament }: { tournament: Tournament }) {
  const { db } = useApp();
  const now = useNow(1000);
  const { rules } = db;
  const status = tournament.status ?? 'scheduled';
  if (status === 'cancelled') return null;
  if (status !== 'live') return null;
  const liveUser = tournament.bracket.find(
      (match) => match.status === 'awaiting_confirmation' && (match.playerAIsUser || match.playerBIsUser),
    );
    return (
      <div className="td-hud td-hud-bracket glass-panel" role="status">
        <div className="td-hud-body">
          <div className="td-hud-lead">
            <span className="eyebrow">
              <span className="live-dot" /> LIVE BRACKET HUD // KEEP MOVING RULE
            </span>
            <strong className="td-hud-title">
              Single-Elimination Bracket Running Asynchronously
            </strong>
            <span className="td-hud-sub">
              Win &amp; Move On: confirm or submit the matching score and the winner advances immediately into the next
              round slot with zero wait — no waiting for slower matches on the other side of the bracket.
              Silent-opponent fallback auto-confirms at 00:00; your next match unlocks as soon as your next opponent is
              decided. No global round stall.
            </span>
          </div>
          {liveUser && liveUser.confirmationDeadline != null && (
            <div className="td-hud-clock">
              <span>{liveUser.label} · FALLBACK AUTO-CONFIRM</span>
              <strong className="td-hud-timer">{formatClock(liveUser.confirmationDeadline - now)}</strong>
              <ProgressBar
                value={Math.max(
                  0,
                  Math.min(
                    100,
                    ((liveUser.confirmationDeadline - now) /
                      Math.max(1, liveUser.confirmationDeadline - (liveUser.reportedAt ?? now))) *
                      100,
                  ),
                )}
                tone="cyan"
                height={6}
                glow
              />
            </div>
          )}
        </div>
        <div className="td-hud-stats">
          <div>
            <span>FALLBACK AUTO-CONFIRM</span>
            <strong>{rules.scoreConfirmMins} min</strong>
          </div>
          <div>
            <span>ASYNC ADVANCEMENT</span>
            <strong>{rules.asyncBracketAdvancement ? 'ON' : 'OFF'}</strong>
          </div>
          <div>
            <span>LIVE MATCHES</span>
            <strong>
              {
                tournament.bracket.filter(
                  (m) => m.status === 'ready' || m.status === 'awaiting_confirmation' || m.status === 'disputed',
                ).length
              }
            </strong>
          </div>
          <div>
            <span>COMPLETED</span>
            <strong>
              {tournament.bracket.filter((m) => m.status === 'completed').length} / {tournament.bracket.length}
            </strong>
          </div>
        </div>
      </div>
    );
  }
/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export function TournamentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [searchParams] = useSearchParams();
  const focusMatchId = searchParams.get('match') ?? '';
  const inviteParam = searchParams.get('invite');
  const { db, profile, enterTournament, openDeposit, toast, gameOf, geoAccess, checkPaidAccess, setLinkedAccount, viewingAsPartnerId } = useApp();
  const now = useNow(1000);
  const [tab, setTab] = useState<TabId>(focusMatchId ? 'bracket' : 'overview');
  const [successOpen, setSuccessOpen] = useState(false);
  const [justEntered, setJustEntered] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [duoOpen, setDuoOpen] = useState(false);
  const [pendingInviteId, setPendingInviteId] = useState<string | null>(null);
  const [lastEntry, setLastEntry] = useState<{ split: SpendSplit; cashback: number } | null>(null);
  const [gateOpen, setGateOpen] = useState(false);
  const [gateValue, setGateValue] = useState('');
  const [gateError, setGateError] = useState('');
  const [gateThenEnter, setGateThenEnter] = useState(false);
  // Live online entry state reported by the Supabase entries panel on this page.
  const backend = useBackend();
  const [liveEntry, setLiveEntry] = useState<LiveEntrySummary | null>(null);
  const [liveFocusTick, setLiveFocusTick] = useState(0);
  const handleLiveChange = useCallback((summary: LiveEntrySummary) => {
    setLiveEntry((prev) =>
      prev &&
      prev.lockedCount === summary.lockedCount &&
      prev.mine === summary.mine &&
      prev.mySpot === summary.mySpot
        ? prev
        : summary,
    );
  }, []);

  const tournament = db.tournaments.find((item) => item.id === id);

  if (!tournament) {
    return (
      <div className="page">
        <div className="container">
          <div className="empty-state glass-panel">
            <span className="empty-icon">
              <Trophy size={26} />
            </span>
            <h3>Tournament not found.</h3>
            <p>This event may have ended or the link is incorrect.</p>
            <Link to="/tournaments" className="btn btn-primary">
              <ArrowLeft size={16} />
              Back to tournaments
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const game = gameOf(tournament.game);
  const isDuo = isBattleRoyaleGame(tournament.game) && tournament.bracketMode === '2v2';
  const registered = tournament.registeredPlayers.some((player) => player.isUser);
  const userRow = tournament.registeredPlayers.find((player) => player.isUser);
  const userDuo = userRow?.duo ?? null;
  const userEntryName = userRow?.username ?? profile.username;
  const filled = tournament.registeredPlayers.length;
  // Captain-side pending duo invite: escrow held, spot NOT locked, team NOT in the bracket.
  const myPendingInvite: DuoInvite | null = isDuo
    ? db.duoInvites.find(
        (invite) =>
          invite.tournamentId === tournament.id &&
          invite.captainId === profile.id &&
          invite.status === 'pending',
      ) ?? null
    : null;
  const showCaptainPendingStrip =
    Boolean(myPendingInvite) && !inviteParam && viewingAsPartnerId !== myPendingInvite?.teammateId;
  const userSpotNumber = userDuo?.spot ?? filled;
  const userCaptainPaid = round2((userRow?.spend?.playCredits ?? 0) + (userRow?.spend?.cash ?? 0));
  const pct = Math.min(100, (filled / tournament.capacity) * 100);
  const cd = countdownParts(tournament.startsAt, now);
  const { settings } = db;
  const finance = tournamentFinanceFor(tournament, settings);
  const status = tournament.status ?? 'scheduled';
  const isCancelled = status === 'cancelled';
  const isClosed = isCancelled || status === 'completed';
  const isLive = status === 'live';
  const registrationOpen = !cd.expired && !isLive && !isClosed;
  const divisionEligible = isEligibleForDivision(profile.sr, tournament.division);
  // Geolocation gate: Free ($0) events only check the state's Free toggle; paid events
  // check VPN / IP first, then the matching Dynamic or Guaranteed Fixed-Prize permission.
  const isFreeEvent = tournament.entryFee <= 0;
  const poolMode = prizePoolModeOf(tournament);
  // Guaranteed-prize events are free to enter ($0) but pay a cash prize; free reward events only check Free.
  const isFreeRewardEvent = isFreeEvent && finance.mode !== 'guaranteed';
  const entryKind = isFreeRewardEvent ? ('free_tournament' as const) : ('paid_tournament' as const);
  const entryAccess = geoAccess(entryKind, { poolMode });
  const entryStateLocked = entryAccess.reason === 'state';
  const entryGeoPending =
    entryAccess.reason === 'vpn' ||
    entryAccess.reason === 'unverified' ||
    entryAccess.reason === 'gps_mismatch';
  // State-locked modes disable the button; VPN / unverified stays clickable so the notice modal opens.
  const canEnter =
    !registered &&
    !myPendingInvite &&
    divisionEligible &&
    registrationOpen &&
    filled < tournament.capacity &&
    !entryStateLocked;

  // Signed in: the hero CTA, spot counter and badges follow the live Supabase entries.
  const liveMode = backend.ready && backend.signedIn;
  // Owner emergency circuit breaker: paid Tournament entries pause; free and Play-Credit-covered entries stay open.
  const emergencyControls =
    liveMode && backend.emergencyControls ? backend.emergencyControls : emergencyControlsOf(db.settings);
  const entryPauseNotice = entryPausedNotice(
    emergencyControls,
    tournament.entryFee,
    liveMode ? backend.walletState : db.wallet,
  );
  const entryPaused = entryPauseNotice !== null;
  const liveLocked = liveMode && liveEntry?.mine === 'locked';
  const livePendingCaptain = liveMode && liveEntry?.mine === 'pending_captain';
  const livePendingTeammate = liveMode && liveEntry?.mine === 'pending_teammate';
  const heroFilled = liveMode && liveEntry ? liveEntry.lockedCount : filled;
  const heroPct = Math.min(100, (heroFilled / tournament.capacity) * 100);
  const openOnlineEntry = () => {
    document.getElementById('online-entry')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setLiveFocusTick((n) => n + 1);
  };

  // Every tournament requires the linked gamertag used by the H2H lobby before registration.
  const gamertagReq = gamertagRequirement(game);
  const gamertagGateReason = gamertagBlockReason(profile, game);
  const engineBadge = bracketEventBadge(tournament.game, tournament.bracketMode);
  const tabs: Array<{ id: TabId; label: string; icon: LucideIcon }> = [
    { id: 'overview', label: 'Overview & Rules', icon: Info },
    { id: 'prize', label: 'Prize Breakdown', icon: Trophy },
    { id: 'bracket', label: 'Bracket', icon: Swords },
    { id: 'players', label: isDuo ? 'Registered Teams' : 'Registered Players', icon: Users },
  ];

  const handleEnter = () => {
    if (registered) {
      setJustEntered(false);
      setSuccessOpen(true);
      return;
    }
    if (myPendingInvite) {
      setPendingInviteId(myPendingInvite.id);
      return;
    }
    if (entryPaused) {
      toast(entryPauseNotice ?? 'New paid Tournament entries are paused for maintenance.', 'warn');
      return;
    }
    const blocked = accountBlockReason(db);
    if (blocked) {
      toast(blocked, 'warn');
      return;
    }
    if (isCancelled) {
      toast('This tournament was cancelled. Entry fees were refunded.', 'warn');
      return;
    }
    if (isClosed) {
      toast('This tournament has ended.', 'warn');
      return;
    }
    if (isLive || cd.expired) {
      toast('Registration is closed — this event has started.', 'warn');
      return;
    }
    if (!divisionEligible) {
      toast(`This event is limited to ${tournament.division} players.`, 'warn');
      return;
    }
    if (filled >= tournament.capacity) {
      toast('This tournament is full. Registration is closed for this field.', 'warn');
      return;
    }
    // Gamertag gate: Group B tournaments require the linked gamertag for that game before registering.
    if (gamertagGateReason && gamertagReq) {
      setGateThenEnter(true);
      setGateValue('');
      setGateError('');
      setGateOpen(true);
      return;
    }
    // Geolocation gate: blocked state / VPN / unverified opens the notice modal.
    // Allowed actions run a fresh logged check inside enterTournament when the player confirms.
    if (!entryAccess.allowed) {
      checkPaidAccess(entryKind, { poolMode });
      return;
    }
    // 2v2 Duo Team Bracket: pick a registered partner username and payment choice first.
    // No spot is locked until the invited partner accepts.
    if (isDuo) {
      setDuoOpen(true);
      return;
    }
    // Open the Entry Confirmation modal so the player sees the exact
    // Play Credits + Available Cash split (and VIP cashback preview) first.
    setConfirmOpen(true);
  };

  const performEnter = () => {
    const result = enterTournament(tournament.id);
    if (result.ok) {
      setJustEntered(true);
      setLastEntry(
        result.split ? { split: result.split, cashback: result.cashback ?? 0 } : null,
      );
      setSuccessOpen(true);
      if (result.split && tournament.entryFee > 0) {
        const cashbackNote =
          (result.cashback ?? 0) > 0
            ? ` VIP cashback +${money(result.cashback ?? 0)} credited to ${bucketLabel(db.monetization.cashbackBucket)}.`
            : '';
        toast(
          `Spot locked. ${splitSentence(result.split, tournament.entryFee)}.${cashbackNote}`,
          'success',
        );
      } else {
        toast('Spot locked. Free entry — no wallet deduction.', 'success');
      }
      return;
    }
    if (result.reason === 'maintenance') {
      toast(result.message ?? 'New paid Tournament entries are paused for maintenance.', 'warn');
      setConfirmOpen(false);
      return;
    }
    if (result.reason === 'onboarding') {
      setConfirmOpen(false);
      return;
    }
    if (result.reason === 'geo') {
      // Geolocation gate blocked the entry; the notice modal explains why.
      setConfirmOpen(false);
      return;
    }
    if (result.reason === 'blocked') {
      toast(result.blocked ?? 'Your account cannot enter matches right now.', 'warn');
      setConfirmOpen(false);
      return;
    }
    if (result.reason === 'gamertag') {
      toast(result.blocked ?? 'Link your gamertag before registering for this tournament.', 'warn');
      setConfirmOpen(false);
      setGateThenEnter(true);
      setGateValue('');
      setGateError('');
      setGateOpen(true);
      return;
    }
    if (result.reason === 'insufficient') {
      toast('Not enough Play Credits or Available Cash. Add funds to enter this tournament.', 'warn');
      openDeposit(
        `Entering ${tournament.title} needs ${money(tournament.entryFee)}. Add funds to claim your spot.`,
      );
      return;
    }
    if (result.reason === 'division') {
      toast(`This event is limited to ${tournament.division} players.`, 'warn');
      return;
    }
    if (result.reason === 'started') {
      toast('Registration is closed — this event has started.', 'warn');
      return;
    }
    if (result.reason === 'registered') {
      setJustEntered(false);
      setSuccessOpen(true);
      return;
    }
    toast('This tournament is full. Try another event.', 'warn');
  };

  const handleGateSubmit = () => {
    if (!gamertagReq) return;
    const clean = gateValue.trim();
    if (!isValidGamertagInput(clean)) {
      setGateError('Enter a valid gamertag (at least 2 characters).');
      return;
    }
    setLinkedAccount(gamertagReq.key, clean);
    setGateOpen(false);
    setGateValue('');
    setGateError('');
    const continueToEntry = gateThenEnter;
    setGateThenEnter(false);
    if (!continueToEntry) return;
    if (!entryAccess.allowed) {
      checkPaidAccess(entryKind, { poolMode });
      return;
    }
    if (registrationOpen && divisionEligible && filled < tournament.capacity && !entryStateLocked) {
      if (isDuo) setDuoOpen(true);
      else setConfirmOpen(true);
    }
  };

  const handleViewTab = () => {
    setSuccessOpen(false);
    setTab('bracket');
    window.setTimeout(() => {
      document.getElementById('td-tabs')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  const enterLabel = isCancelled
    ? 'Tournament Cancelled · Refunded'
    : registered
      ? isLive
        ? 'Spot Locked — Event Live'
        : 'Spot Locked — View Entry'
      : myPendingInvite
        ? 'View Invite · Pending Partner'
      : entryStateLocked
        ? isFreeRewardEvent
          ? 'Unavailable in Your State'
          : 'Restricted in Your State'
        : !registrationOpen
          ? 'Registration Closed'
          : !divisionEligible
            ? `Requires ${tournament.division}`
            : filled >= tournament.capacity
              ? 'Tournament Full'
              : gamertagGateReason && gamertagReq
                ? `Link ${gamertagReq.label} to Enter`
                : `Enter Tournament · ${money(tournament.entryFee)}`;

  return (
    <div className="page tourn-detail-page">
      <div className="container">
        <Link to="/tournaments" className="back-link">
          <ArrowLeft size={15} />
          All tournaments
        </Link>

        {entryPauseNotice && (
          <div className="ecb-maintenance-banner ecb-inline-banner" role="alert">
            <span className="ecb-maintenance-icon">
              <AlertTriangle size={19} />
            </span>
            <div>
              <strong>NEW PAID TOURNAMENT ENTRIES ARE PAUSED</strong>
              <span>{entryPauseNotice}</span>
              <em>Free and Play-Credit-covered entries remain open. Active in-progress tournaments and matches finish and settle normally.</em>
            </div>
          </div>
        )}

        <TournamentDuoInviteBanner tournamentId={tournament.id} inviteId={inviteParam} />

        {showCaptainPendingStrip && myPendingInvite && (
          <DuoCaptainPendingStrip
            invite={myPendingInvite}
            tournament={tournament}
            onOpen={() => setPendingInviteId(myPendingInvite.id)}
          />
        )}

        <section className="td-hero">
          <div className="td-hero-bg" style={{ backgroundImage: `url("${gameHeroArt(game)}")` }} />
          <div className="td-hero-shade" />
          <div className="td-hero-content">
            <div className="td-hero-main">
              <div className="td-tags">
                <span className="cc-game-pill">
                  <i style={{ background: game.accent }} />
                  {game.name}
                </span>
                <Badge tone="violet">{tournament.division}</Badge>
                <Badge tone="cyan">{engineBadge}</Badge>
                {finance.mode === 'guaranteed' && (
                  <Badge tone="amber">
                    <BadgeCheck size={12} /> GUARANTEED {money(finance.pool)} · FREE ENTRY
                  </Badge>
                )}
                {isFreeRewardEvent && <Badge tone="neutral">FREE ENTRY · $0</Badge>}
                {!liveMode && entryStateLocked && !registered && (
                  <Badge tone="crimson">
                    <Lock size={12} /> {isFreeRewardEvent ? 'UNAVAILABLE IN YOUR STATE' : 'RESTRICTED IN YOUR STATE'}
                  </Badge>
                )}
                {isLive && (
                  <Badge tone="emerald">
                    <span className="live-dot" /> LIVE NOW
                  </Badge>
                )}
                {isCancelled && <Badge tone="crimson">CANCELLED · REFUNDED</Badge>}
                {status === 'completed' && <Badge tone="neutral">COMPLETED</Badge>}
                {liveLocked && (
                  <Badge tone="emerald">
                    <CheckCircle2 size={12} /> SPOT LOCKED • ONLINE
                  </Badge>
                )}
                {livePendingCaptain && (
                  <Badge tone="amber">
                    <Hourglass size={12} /> INVITE SENT • AWAITING PARTNER
                  </Badge>
                )}
                {livePendingTeammate && (
                  <Badge tone="amber">
                    <Hourglass size={12} /> TEAM INVITE • ACTION NEEDED
                  </Badge>
                )}
                {!liveMode && registered && (
                  <Badge tone="emerald">
                    <CheckCircle2 size={12} /> SPOT LOCKED
                  </Badge>
                )}
                {!liveMode && myPendingInvite && !registered && (
                  <Badge tone="amber">
                    <Hourglass size={12} /> INVITE SENT • AWAITING PARTNER
                  </Badge>
                )}
              </div>
              <h1>{tournament.title}</h1>
              <p className="td-tagline">{tournament.tagline}</p>
              <div className="td-meta-row">
                <div>
                  <span>STARTS IN</span>
                  <strong className={`mono ${cd.total < 3600_000 ? 'amber' : 'cyan'}`}>
                    {cd.expired || isLive
                      ? 'LIVE NOW'
                      : isCancelled
                        ? 'CANCELLED'
                        : cd.clock}
                  </strong>
                </div>
                <div>
                  <span>ENTRY FEE</span>
                  <strong className="mono">{money(tournament.entryFee)}</strong>
                </div>
                <div>
                  <span>SPOTS</span>
                  <strong className="mono">
                    {heroFilled} / {tournament.capacity}
                  </strong>
                </div>
                <div>
                  <span>PRIZE SPLIT</span>
                  <strong className="mono">Top {Math.max(1, tournament.prizeSplit?.length ?? 3)} paid</strong>
                </div>
              </div>

              {isModerateRisk(game) && (
                <p className="td-disclaimer" role="note">
                  <ShieldAlert size={13} /> <strong>{MODERATE_RISK_LABEL}</strong> — {disclaimerFor(game)}
                </p>
              )}
            </div>

            <div className="td-hero-cta">
              <div className={`td-prize-box ${finance.mode === 'guaranteed' ? 'guaranteed' : ''} ${isFreeRewardEvent ? 'free' : ''}`}>
                <span>
                  {finance.mode === 'guaranteed'
                    ? 'GUARANTEED FIXED PRIZE POOL · FREE ENTRY'
                    : isFreeRewardEvent
                      ? 'FREE ($0) TOURNAMENT'
                      : 'LIVE PRIZE POOL'}
                </span>
                <strong>{money(finance.pool)}</strong>
                <em>
                  {finance.mode === 'guaranteed'
                    ? `Free entry ($0) · guaranteed regardless of entrants · ${filled} registered · platform-funded`
                    : isFreeRewardEvent
                      ? 'Play Credits, RP & badges · no cash entry'
                      : `After ${pctLabel(settings.tournamentFeePct)} platform fee (${money(finance.fee)} · ${filled} entrants)`}
                </em>
              </div>
              <div className="td-entrant-bar">
                <div className="td-entrant-top">
                  <span>
                    <Users size={13} /> {heroFilled} / {tournament.capacity} spots filled
                  </span>
                  <strong>{Math.max(0, tournament.capacity - heroFilled)} left</strong>
                </div>
                <ProgressBar value={heroPct} tone={heroPct >= 85 ? 'amber' : 'cyan'} height={7} glow />
              </div>
              <button
                type="button"
                className={`btn btn-lg ${
                  liveLocked || (!liveMode && registered)
                    ? 'btn-emerald-outline'
                    : livePendingCaptain || livePendingTeammate || (!liveMode && myPendingInvite)
                      ? 'btn-amber-outline'
                      : 'btn-cash'
                }`}
                onClick={liveMode ? openOnlineEntry : handleEnter}
                disabled={
                  liveMode
                    ? liveLocked || livePendingCaptain || (entryPaused && !liveLocked)
                    : (!canEnter && !registered && !myPendingInvite) || (entryPaused && !registered)
                }
                title={entryPaused && !registered ? entryPauseNotice ?? undefined : undefined}
              >
                {entryPaused && !registered && !liveLocked ? (
                  <>
                    <Lock size={19} /> Paid Entries Paused
                  </>
                ) : liveLocked ? (
                  <>
                    <BadgeCheck size={19} />
                    {liveEntry?.mySpot ? `Spot #${liveEntry.mySpot} locked online` : 'Spot locked online'}
                  </>
                ) : livePendingCaptain ? (
                  <>
                    <Hourglass size={18} />
                    Invite sent — awaiting partner
                  </>
                ) : livePendingTeammate ? (
                  <>
                    <Hourglass size={18} />
                    Accept your team invite
                  </>
                ) : liveMode ? (
                  <>
                    <Trophy size={18} />
                    {entryStateLocked
                      ? enterLabel
                      : `Enter Tournament · ${money(tournament.entryFee)}`}
                  </>
                ) : registered ? (
                  <>
                    <BadgeCheck size={19} />
                    {enterLabel}
                  </>
                ) : myPendingInvite ? (
                  <>
                    <Hourglass size={18} />
                    {enterLabel}
                  </>
                ) : !registrationOpen || entryStateLocked || Boolean(gamertagGateReason) ? (
                  <>
                    <Lock size={18} />
                    {enterLabel}
                  </>
                ) : (
                  <>
                    <Trophy size={18} />
                    {enterLabel}
                  </>
                )}
              </button>
              <span className="td-cta-note">
                {liveLocked
                  ? `Your online spot${liveEntry?.mySpot ? ` #${liveEntry.mySpot}` : ''} is locked in Supabase. ${tournament.entryFee > 0 ? 'Entry paid.' : 'Free entry.'} Play bracket matches when the event goes live.`
                  : livePendingCaptain
                    ? 'Team invite sent to your partner. Funds are held in escrow and the spot locks when they accept. Cancel from Online entries below for a full refund.'
                    : livePendingTeammate
                      ? 'Your partner invited you to team up. Accept or decline the invite in Online entries below.'
                      : liveMode
                        ? 'Online entry is live. Tap to jump to Online entries below — your wallet is debited only after the state / VPN check passes.'
                        : isCancelled
                  ? 'Staff cancelled this event. Every entry fee was refunded to its original wallet buckets.'
                  : registered
                    ? isLive
                      ? `${tournament.entryFee > 0 ? 'Entry paid.' : 'Free entry.'} The event is live — play your bracket match from the Bracket tab.`
                      : `${tournament.entryFee > 0 ? 'Entry paid.' : finance.mode === 'guaranteed' ? 'Free entry (guaranteed prize).' : 'Free entry.'} Your spot is locked — the bracket starts automatically at the scheduled time with at least 2 registered teams.`
                    : myPendingInvite
                      ? `Invite Sent to @${myPendingInvite.teammateUsername} — awaiting partner acceptance. ${money(myPendingInvite.captainDue)} is held in pending escrow and refunded 100% if declined, expired, full or started. No bracket spot is locked yet.`
                    : entryStateLocked
                      ? entryAccess.message
                      : !registrationOpen
                        ? 'Registration closed when the event went live.'
                        : !divisionEligible
                          ? `Your SR: ${profile.sr} (${getTier(profile.sr)}). This event requires ${tournament.division}.`
                          : filled >= tournament.capacity
                            ? 'This tournament is full. Registration is closed for this field.'
                            : gamertagGateReason && gamertagReq
                              ? `Link your ${gamertagReq.label} to register for ${game.name} tournaments — the same linked ID the H2H lobby requires.`
                              : entryGeoPending
                                ? entryAccess.reason === 'vpn'
                                  ? 'VPN or proxy detected — click the button to review how to verify your U.S. state eligibility for cash play.'
                                  : entryAccess.message
                                : tournament.entryFee > 0
                                  ? 'Play Credits are used first, then Available Cash. You review the exact split before confirming.'
                                  : 'Free entry — no wallet deduction.'}
              </span>
            </div>
          </div>
        </section>

        <div className="geo-badge-row">
          <GeoRestrictionBadge />
        </div>

        <TournamentHud tournament={tournament} />

        <div className="td-tabs" id="td-tabs" role="tablist" aria-label="Tournament details">
          {tabs.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={`td-tab ${tab === item.id ? 'active' : ''}`}
                onClick={() => setTab(item.id)}
              >
                <Icon size={15} />
                {item.label}
                {item.id === 'players' && <span className="tab-count">{heroFilled}</span>}
              </button>
            );
          })}
        </div>

        <div className="td-content" role="tabpanel">
          {tab === 'overview' && <OverviewTab tournament={tournament} />}
          {tab === 'prize' && <PrizeTab tournament={tournament} />}
          {tab === 'bracket' && <BracketView tournament={tournament} registered={registered} focusMatchId={focusMatchId} />}
          {tab === 'players' && <PlayersTab tournament={tournament} registered={registered} />}
        </div>

        <BackendTournamentEntries
          tournamentId={tournament.id}
          entryFee={tournament.entryFee}
          poolMode={prizePoolModeOf(tournament)}
          isDuo={tournament.bracketMode === '2v2'}
          onLiveChange={handleLiveChange}
          focusTick={liveFocusTick}
        />
      </div>

      <Modal
        open={successOpen}
        onClose={() => setSuccessOpen(false)}
        size="md"
        labelledBy="entry-success-title"
        className="entry-success-modal"
      >
        <ModalClose onClose={() => setSuccessOpen(false)} />
        <div className="entry-success">
          <span className="success-orb big">
            <CheckCircle2 size={38} />
          </span>
          <span className="eyebrow entry-status-badge emerald">
            <CheckCircle2 size={13} /> REGISTRATION LOCKED
          </span>
          <h2 id="entry-success-title">
            {userDuo
              ? `You're in, @${userDuo.captainUsername} & @${userDuo.teammateUsername}.`
              : justEntered
                ? `You're in, ${userEntryName}.`
                : 'Your spot is locked.'}
          </h2>
          <p>
            {userDuo ? (
              <>
                {duoLockedMessage(userDuo.captainUsername, userDuo.teammateUsername, userDuo.spot, tournament.title)}{' '}
                {tournament.entryFee > 0
                  ? userDuo.paymentMode === 'split_entry'
                    ? `Team entry ${money(tournament.entryFee)} paid: @${userDuo.captainUsername} ${money(
                        round2(tournament.entryFee - userDuo.teammatePaid),
                      )} + @${userDuo.teammateUsername} ${money(userDuo.teammatePaid)}.`
                    : `Team entry ${money(tournament.entryFee)} covered by @${userDuo.captainUsername}.`
                  : 'Free entry — no wallet deduction.'}
                {(userRow?.cashback ?? 0) > 0 && (
                  <>
                    {' '}
                    VIP cashback <strong>+{money(userRow?.cashback ?? 0)}</strong> was credited to{' '}
                    <strong>{bucketLabel(userRow?.cashbackBucket ?? db.monetization.cashbackBucket)}</strong>.
                  </>
                )}
              </>
            ) : justEntered ? (
              lastEntry && tournament.entryFee > 0 ? (
                <>
                  {splitSentence(lastEntry.split, tournament.entryFee)}. Your spot in{' '}
                  <strong>{tournament.title}</strong> is confirmed.
                  {lastEntry.cashback > 0 && (
                    <>
                      {' '}
                      VIP cashback <strong>+{money(lastEntry.cashback)}</strong> was credited to{' '}
                      <strong>{bucketLabel(db.monetization.cashbackBucket)}</strong>.
                    </>
                  )}
                </>
              ) : (
                <>
                  Free entry locked — no wallet deduction. Your spot in{' '}
                  <strong>{tournament.title}</strong> is confirmed.
                </>
              )
            ) : (
              <>
                You are registered for <strong>{tournament.title}</strong> as{' '}
                <strong>{userEntryName}</strong>.
              </>
            )}
          </p>
          {userDuo
            ? userCaptainPaid > 0 && (
                <EntryPaymentNote
                  amount={userCaptainPaid}
                  split={userRow?.spend ?? null}
                  kind="tournament"
                  showBalances={false}
                  showCashback={false}
                  compact
                />
              )
            : justEntered &&
              lastEntry &&
              tournament.entryFee > 0 && (
                <EntryPaymentNote
                  amount={tournament.entryFee}
                  split={lastEntry.split}
                  kind="tournament"
                  showBalances={false}
                  showCashback={false}
                  compact
                />
              )}
          <div className="entry-success-grid">
            <div>
              <span>SPOT</span>
              <strong>
                #{userSpotNumber} / {tournament.capacity}
              </strong>
            </div>
            <div>
              <span>DIVISION</span>
              <strong>{tournament.division}</strong>
            </div>
            <div>
              <span>ENTRY PAID</span>
              <strong>{money(tournament.entryFee)}</strong>
            </div>
            <div>
              <span>STARTS IN</span>
              <strong>{cd.expired || isLive ? 'LIVE NOW' : cd.clock}</strong>
            </div>
          </div>
          <div className="inline-note">
            <Info size={14} />
            {userDuo
              ? `Your spot is locked. @${userDuo.captainUsername} & @${userDuo.teammateUsername} are now in the bracket and the Registered Teams list.`
              : 'Your spot is locked. Your name is now in the bracket and the Registered Players list.'}
          </div>
          <div className="modal-foot">
            <button type="button" className="btn btn-ghost" onClick={() => setSuccessOpen(false)}>
              Done
            </button>
            <button type="button" className="btn btn-primary" onClick={handleViewTab}>
              View Bracket
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
      </Modal>

      <DuoRegisterModal
        tournament={tournament}
        open={duoOpen}
        onClose={() => setDuoOpen(false)}
        onSent={(inviteId) => {
          setDuoOpen(false);
          setPendingInviteId(inviteId);
        }}
      />

      <DuoPendingModal inviteId={pendingInviteId} onClose={() => setPendingInviteId(null)} />

      <Modal
        open={gateOpen && Boolean(gamertagReq)}
        onClose={() => {
          setGateOpen(false);
          setGateThenEnter(false);
          setGateError('');
        }}
        size="md"
        labelledBy="td-gamertag-gate-title"
        className="td-gate-modal"
      >
        <div className="td-gamertag-gate">
          <ModalClose
            onClose={() => {
              setGateOpen(false);
              setGateThenEnter(false);
              setGateError('');
            }}
          />
          <span className="eyebrow">
            <KeyRound size={13} /> GAMERTAG REQUIRED // {game.name.toUpperCase()}
          </span>
          <h2 id="td-gamertag-gate-title">Link Your {gamertagReq?.label} to Register</h2>
          <p>
            You must link your <strong>{gamertagReq?.label}</strong> before registering for{' '}
            <strong>{game.name}</strong> tournaments. This is the same linked ID the H2H lobby requires.
          </p>
          <label className="td-field" htmlFor="td-gamertag-gate-input">
            <span>{gamertagReq?.label.toUpperCase()} *</span>
            <input
              id="td-gamertag-gate-input"
              className="field-input"
              type="text"
              value={gateValue}
              onChange={(event) => {
                setGateValue(event.target.value);
                setGateError('');
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  handleGateSubmit();
                }
              }}
              placeholder={gamertagReq?.placeholder}
              maxLength={40}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={Boolean(gateError)}
            />
          </label>
          {gateError && (
            <p className="td-submit-error" role="alert">
              <AlertTriangle size={13} /> {gateError}
            </p>
          )}
          <p className="td-gate-foot">
            <ShieldCheck size={12} /> Saved to your player profile. The registration gate unlocks instantly — the
            bracket uses this exact gamertag for your matches.
          </p>
          <div className="modal-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setGateOpen(false);
                setGateThenEnter(false);
                setGateError('');
              }}
            >
              Cancel
            </button>
            <button type="button" className="btn btn-primary" onClick={handleGateSubmit}>
              <ShieldCheck size={16} /> Save Gamertag &amp; Continue
            </button>
          </div>
        </div>
      </Modal>

      <EntryConfirmModal
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        eyebrow="TOURNAMENT // ENTRY CONFIRMATION"
        title={`Enter ${tournament.title}?`}
        subtitle={
          tournament.entryFee > 0
            ? 'Review exactly how your wallet will be charged before locking your spot.'
            : 'Free entry ($0) — no wallet charge. Review the details before locking your spot.'
        }
        amount={tournament.entryFee}
        kind="tournament"
        confirmLabel={tournament.entryFee > 0 ? 'Confirm & Lock Spot' : 'Confirm Free Entry'}
        onConfirm={() => {
          setConfirmOpen(false);
          performEnter();
        }}
        meta={
          <div className="ec-meta">
            <div>
              <span>GAME &amp; ENGINE</span>
              <strong>
                {game.name} · {engineBadge}
              </strong>
            </div>
            <div>
              <span>DIVISION</span>
              <strong>{tournament.division}</strong>
            </div>
            <div>
              <span>ENTRY FEE</span>
              <strong>{tournament.entryFee > 0 ? money(tournament.entryFee) : 'FREE'}</strong>
            </div>
            <div>
              <span>SPOTS LEFT</span>
              <strong>
                {Math.max(0, tournament.capacity - filled)} of {tournament.capacity}
              </strong>
            </div>
            <div>
              <span>{finance.mode === 'guaranteed' ? 'GUARANTEED PRIZE POOL' : 'PRIZE POOL'}</span>
              <strong className="emerald">{money(finance.pool)}</strong>
            </div>
            <div>
              <span>STARTS IN</span>
              <strong>{cd.expired || isLive ? 'LIVE NOW' : cd.clock}</strong>
            </div>
          </div>
        }
      />
    </div>
  );
}
