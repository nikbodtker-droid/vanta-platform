import { Link } from 'react-router-dom';
import {
  ArrowUpRight,
  BadgeDollarSign,
  CheckCircle2,
  Clock,
  Crown,
  Hourglass,
  Lock,
  ShieldAlert,
  Swords,
  Trophy,
  Users,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type { GameConfig, PlatformSettings, Tournament } from '../types';
import { tournamentFinanceFor, pctLabel } from '../lib/fees';
import { prizePoolModeOf } from '../lib/stateCompliance';
import { bracketEventBadge } from '../lib/tournamentRules';
import { countdownParts, money } from '../lib/format';
import { useNow } from '../hooks/useNow';
import { GeoRestrictionBadge } from '../components/GeoRestrictionBadge';
import { disclaimerFor, isModerateRisk } from '../data/gameCatalog';
import { gameArt } from '../lib/platform';
import { ProgressBar } from '../components/ui';
import heroArena from '../assets/hero-arena.jpg';

function startLabel(tournament: Tournament, now: number): { text: string; soon: boolean; live: boolean } {
  const cd = countdownParts(tournament.startsAt, now);
  if (tournament.status === 'live') return { text: 'LIVE NOW', soon: true, live: true };
  if (cd.expired) return { text: 'LIVE NOW', soon: true, live: true };
  if (cd.days > 0) {
    return { text: `Starts in ${cd.days}d ${String(cd.hours).padStart(2, '0')}h`, soon: false, live: false };
  }
  if (cd.hours > 0) {
    return {
      text: `Starts in ${String(cd.hours).padStart(2, '0')}:${String(cd.minutes).padStart(2, '0')}:${String(cd.seconds).padStart(2, '0')}`,
      soon: cd.total < 60 * 60 * 1000,
      live: false,
    };
  }
  return {
    text: `Starts in ${String(cd.minutes).padStart(2, '0')}:${String(cd.seconds).padStart(2, '0')}`,
    soon: true,
    live: false,
  };
}

function TournamentCard({
  tournament,
  now,
  game,
  settings,
  locked,
  freeAlternative,
}: {
  tournament: Tournament;
  now: number;
  game: GameConfig;
  settings: PlatformSettings;
  /** True when the event's mode (Dynamic, Guaranteed or Free) is OFF for the detected state. */
  locked: boolean;
  /** True when this paid event is locked in a restricted state where Free ($0) tournaments remain open. */
  freeAlternative: boolean;
}) {
  const { db, profile } = useApp();
  const filled = tournament.registeredPlayers.length;
  const pct = Math.min(100, (filled / tournament.capacity) * 100);
  const registered = tournament.registeredPlayers.some((player) => player.isUser);
  // 2v2 duo invite sent by the demo captain: escrow held, spot NOT locked.
  const pendingInvite = registered
    ? null
    : db.duoInvites.find(
        (invite) =>
          invite.tournamentId === tournament.id && invite.captainId === profile.id && invite.status === 'pending',
      ) ?? null;
  const start = startLabel(tournament, now);
  const FormatIcon = Swords;
  const engineBadge = bracketEventBadge(tournament.game, tournament.bracketMode);
  // Dynamic pool = entrants × entry fee × (1 − fee) using the live fee; guaranteed = fixed $X.
  const finance = tournamentFinanceFor(tournament, settings);
  const isFreeReward = tournament.entryFee <= 0 && finance.mode !== 'guaranteed';

  return (
    <Link
      to={`/tournaments/${tournament.id}`}
      className={`tourn-card ${tournament.featured ? 'featured' : ''} ${registered ? 'registered' : ''} ${pendingInvite ? 'is-pending' : ''}`}
    >
      <div
        className="tourn-art"
        style={{
          backgroundImage: `linear-gradient(180deg, rgba(7,9,14,.06) 0%, rgba(7,9,14,.3) 45%, rgba(9,13,22,.96) 100%), url("${gameArt(game)}")`,
        }}
      >
        <div className="tourn-art-top">
          <span className="cc-game-pill">
            <i style={{ background: game.accent }} />
            {game.name}
          </span>
          <span className="tourn-division">{tournament.division}</span>
        </div>
        <div className="tourn-art-bottom">
          <span className="tourn-format" title={tournament.format}>
            <FormatIcon size={13} />
            {engineBadge}
          </span>
          <span className={`tourn-countdown ${start.soon ? 'soon' : ''} ${start.live ? 'live' : ''}`}>
            <Clock size={13} />
            {start.text}
          </span>
        </div>
      </div>

      <div className="tourn-body">
        <div className="tourn-title-row">
          <div>
            <h3>{tournament.title}</h3>
            <p>{tournament.tagline}</p>
          </div>
          <div className="tourn-badges">
            {registered ? (
              <span className="badge badge-emerald">
                <CheckCircle2 size={12} /> SPOT LOCKED
              </span>
            ) : pendingInvite ? (
              <span
                className="badge badge-amber"
                title={`Invite Sent to @${pendingInvite.teammateUsername} — awaiting partner acceptance. No bracket spot is locked yet.`}
              >
                <Hourglass size={12} /> INVITE PENDING
              </span>
            ) : locked ? (
              <span
                className="badge badge-crimson"
                title={
                  freeAlternative
                    ? 'Paid play is restricted in your state — Free ($0) tournaments remain open.'
                    : 'This mode is not available in your state.'
                }
              >
                <Lock size={12} />{' '}
                {freeAlternative ? 'FREE ($0) ONLY IN YOUR STATE' : 'UNAVAILABLE IN YOUR STATE'}
              </span>
            ) : (
              <>
                {tournament.featured && (
                  <span className="badge badge-amber">
                    <Crown size={12} /> FEATURED
                  </span>
                )}
                {finance.mode === 'guaranteed' && (
                  <span className="badge badge-amber">
                    <BadgeDollarSign size={12} /> GUARANTEED
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        <div className={`tourn-prize ${finance.mode === 'guaranteed' ? 'guaranteed' : ''} ${isFreeReward ? 'free' : ''}`}>
          <span>
            {finance.mode === 'guaranteed'
              ? 'GUARANTEED FIXED PRIZE POOL · FREE ENTRY'
              : isFreeReward
                ? 'FREE ($0) TOURNAMENT'
                : 'LIVE PRIZE POOL'}
          </span>
          <strong>{money(finance.pool)}</strong>
          <em>
            {finance.mode === 'guaranteed'
              ? `Free entry ($0) · guaranteed regardless of entrants · ${filled} registered`
              : isFreeReward
                ? 'Play Credits, RP & badges · no cash entry'
                : `After ${pctLabel(settings.tournamentFeePct)} platform fee · ${finance.entrants} entrants × ${money(tournament.entryFee)}`}
          </em>
        </div>

        <div className="tourn-entrants">
          <div className="tourn-entrants-top">
            <span>
              <Users size={13} />
              {filled} / {tournament.capacity} spots filled
            </span>
            <strong>{Math.round(pct)}%</strong>
          </div>
          <ProgressBar value={pct} tone={pct >= 85 ? 'amber' : 'cyan'} height={7} glow />
        </div>

        {/* Fine print sits above the pinned footer so every card's title, prize and
            entrants blocks line up across the grid row. */}
        {isModerateRisk(game) && (
          <p className="cc-disclaimer tourn-disclaimer">
            <ShieldAlert size={12} /> {disclaimerFor(game)}
          </p>
        )}

        <div className="tourn-foot">
          <div>
            <span>ENTRY FEE</span>
            <strong>{money(tournament.entryFee)}</strong>
          </div>
          <div>
            <span>DIVISION</span>
            <strong>{tournament.division}</strong>
          </div>
          <span className="tourn-cta">
            {registered ? 'View Event' : pendingInvite ? 'View Invite' : 'View & Enter'}
            <ArrowUpRight size={15} />
          </span>
        </div>
      </div>
    </Link>
  );
}

export function TournamentsPage() {
  const { db, gameOf, geoAccess } = useApp();
  const now = useNow(1000);
  const { settings } = db;
  const tournaments = db.tournaments.filter((tournament) => tournament.status !== 'cancelled');
  const totalPools = tournaments.reduce(
    (sum, tournament) => sum + tournamentFinanceFor(tournament, settings).pool,
    0,
  );
  const poolSharePct = pctLabel(Math.max(0, 100 - settings.tournamentFeePct));
  const freeTournamentsOpen = geoAccess('free_tournament').allowed;

  return (
    <div className="page tournaments-page">
      <div className="container">
        <header className="tourn-head">
          <div className="tourn-head-bg" style={{ backgroundImage: `url(${heroArena})` }} />
          <div className="tourn-head-content">
            <div className="tourn-head-copy">
              <span className="eyebrow">
                <span className="live-dot" /> TOURNAMENT SERIES // SEASON 07
              </span>
              <h1>
                STEP ONTO THE <span className="grad-cyan">BIG STAGE.</span>
              </h1>
              <p>
                Every tournament is a Win-and-Advance Single-Elimination bracket. Warzone, Fortnite and
                Battlefield 6 run 1v1 Solo and 2v2 Duo Team Kill-Race brackets; Sports and 1v1 Gunfight titles
                run 1v1 brackets. Dynamic prize pools are {poolSharePct} of entry fees — the other{' '}
                {pctLabel(settings.tournamentFeePct)} is the only platform fee. Guaranteed Fixed Prize Pool events are
                free to enter ($0) and pay a fixed cash prize to the winners.
              </p>
            </div>
            <div className="tourn-head-stats">
              <div>
                <span>PRIZE POOLS LIVE</span>
                <strong className="emerald">{money(totalPools)}</strong>
              </div>
              <div>
                <span>EVENTS THIS WEEK</span>
                <strong>{tournaments.length}</strong>
              </div>
              <div>
                <span>PLATFORM FEE</span>
                <strong>{pctLabel(settings.tournamentFeePct)}</strong>
              </div>
            </div>
          </div>
        </header>

        <div className="geo-badge-row">
          <GeoRestrictionBadge />
        </div>

        <div className="section-head tourn-grid-head">
          <div>
            <span className="eyebrow">UPCOMING EVENTS</span>
            <h2>Choose your battleground.</h2>
          </div>
          <span className="head-note">
            <span className="live-dot emerald" /> Registration open · spots update live
          </span>
        </div>

        {tournaments.length > 0 ? (
          <div className="tourn-grid">
            {tournaments.map((tournament) => {
              const isFreeReward =
                tournament.entryFee <= 0 && prizePoolModeOf(tournament) !== 'guaranteed';
              const access = isFreeReward
                ? geoAccess('free_tournament')
                : geoAccess('paid_tournament', { poolMode: prizePoolModeOf(tournament) });
              const locked = !access.allowed && access.reason === 'state';
              return (
                <TournamentCard
                  key={tournament.id}
                  tournament={tournament}
                  now={now}
                  game={gameOf(tournament.game)}
                  settings={settings}
                  locked={locked}
                  freeAlternative={locked && !isFreeReward && freeTournamentsOpen && access.allPaidOff}
                />
              );
            })}
          </div>
        ) : (
          <div className="empty-state glass-panel">
            <span className="empty-icon">
              <Trophy size={26} />
            </span>
            <h3>No tournaments are open right now.</h3>
            <p>Staff can launch a new event from the Operations Command Center.</p>
          </div>
        )}
      </div>
    </div>
  );
}
