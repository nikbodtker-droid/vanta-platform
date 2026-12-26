import { useEffect, useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  Banknote,
  CheckCircle2,
  ChevronDown,
  Clock,
  Gamepad2,
  KeyRound,
  LayoutGrid,
  Loader2,
  Lock,
  Percent,
  Plus,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Target,
  UserCheck,
  Users,
  XCircle,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { TournamentDuoInviteBanner } from '../components/TournamentDuoFlow';
import { OnlineMatchPanel } from '../components/OnlineMatchPanel';
import { StreamSelfTestCard } from '../components/StreamSelfTestCard';
import { LaunchChecklist } from '../components/LaunchChecklist';
import { accountBlockReason } from '../lib/penalties';
import { breakerNotice, emergencyControlsOf, entryBreakerBlocks } from '../lib/emergency';
import type {
  Challenge,
  GameConfig,
  GameId,
  MatchFormat,
  PlatformId,
  PlatformSettings,
  UserProfile,
} from '../types';
import {
  NEW_PLAYER_THRESHOLD,
  PLATFORMS,
  SIMILAR_SKILL_RANGE,
} from '../data/games';
import { USER_ID, findPlayer } from '../data/seed';
import { h2hNetPayout, h2hPot, pctLabel } from '../lib/fees';
import { formatWinRate, money, relativeTime } from '../lib/format';
import { QuickMatchPanel, type H2hSetupMode } from '../components/QuickMatchPanel';
import { EntryConfirmModal } from '../components/EntryConfirmModal';
import { GameRulesPanel } from '../components/GameRulesPanel';
import {
  formatBadge,
  formatRulePills,
  gameArt,
  groupGamesByCategory,
  officialTiebreaker,
} from '../lib/platform';
import { isSportsGame } from '../lib/rulebooks';
import {
  MODERATE_RISK_LABEL,
  disclaimerFor,
  isModerateRisk,
  restrictedTeamsSummary,
} from '../data/gameCatalog';
import {
  gamertagBlockedMessage,
  gamertagGateHeadline,
  gamertagRequirement,
  hasLinkedGamertag,
  isValidGamertagInput,
  linkedGamertag,
  type GamertagRequirement,
} from '../lib/gamertags';
import { GeoRestrictionBadge } from '../components/GeoRestrictionBadge';
import {
  Avatar,
  NewPlayerBadge,
  PlatformChip,
  RecentForm,
  SrPill,
} from '../components/ui';
import heroArena from '../assets/hero-arena.jpg';

type FormatFilter = 'all' | MatchFormat;
type EntryFilter = 'all' | number;
type SkillFilter = 'all' | 'similar';

/** Only platforms the selected game supports, in a clean Crossplay-first order. */
function supportedPlatformsFor(game?: Pick<GameConfig, 'platforms'>): PlatformId[] {
  const supported = new Set(game?.platforms?.length ? game.platforms : PLATFORMS);
  const ordered = PLATFORMS.filter((platform) => supported.has(platform));
  return ordered.length > 0 ? ordered : [...PLATFORMS];
}

/** Default to COD: Warzone when active (same default as Match Setup), otherwise the first game. */
function preferredFeedGame(games: GameConfig[]): GameConfig | undefined {
  const active = games.filter((game) => game.status === 'active');
  return active.find((game) => game.id === 'warzone') ?? active[0] ?? games[0];
}

function FilterPill({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`filter-pill ${active ? 'active' : ''}`}
      onClick={onClick}
      aria-pressed={active}
    >
      {children}
    </button>
  );
}

function ChallengeCard({
  challenge,
  profile,
  game,
  settings,
  onAccept,
  locked = false,
  lockLabel = 'Restricted in Your State',
  paused = false,
  pauseLabel,
}: {
  challenge: Challenge;
  profile: UserProfile;
  game: GameConfig;
  settings: PlatformSettings;
  onAccept: (challenge: Challenge) => void;
  /** True when Paid H2H Matches are OFF for the player's detected state. */
  locked?: boolean;
  lockLabel?: string;
  /** True when the Owner entries circuit breaker blocks this paid entry. */
  paused?: boolean;
  pauseLabel?: string;
}) {
  const { formatOf } = useApp();
  const creator = challenge.creatorId === USER_ID ? profile : findPlayer(challenge.creatorId);
  if (!creator) return null;

  const isOwn = challenge.creatorId === USER_ID;
  const matches = creator.wins + creator.losses;
  const isNew = matches < NEW_PLAYER_THRESHOLD;
  const skillBlocked =
    !isOwn &&
    challenge.skillRestriction === 'similar' &&
    Math.abs(creator.sr - profile.sr) > SIMILAR_SKILL_RANGE;
  // 2v2 team challenge: the prize pool is the Total Prize Pool stored on the challenge; 1v1 keeps the existing prize-pool math.
  const teamPot = challenge.teamTotalPot;
  const isTeamChallenge = teamPot != null;
  const pot = isTeamChallenge ? teamPot : h2hPot(challenge.entryFee);
  const net = h2hNetPayout(pot, settings);
  const ownMatchId = isOwn ? challenge.id.replace('c_user_', '') : '';
  const formatDef = formatOf(challenge.game, challenge.format);
  // Live Owner badge pill wins so size/team updates show at once; stored badge is the fallback.
  const badge = formatBadge(formatDef) || challenge.formatBadge || '';
  const rules = challenge.formatRules?.length
    ? challenge.formatRules
    : formatRulePills(formatDef);
  const restrictedTeams = challenge.restrictedTeams ?? [];
  const hasRestricted = restrictedTeams.length > 0;
  const approvalRequired = Boolean(challenge.approvalRequired);
  const actionLabel = approvalRequired ? 'Request to Join' : 'Accept Match';

  return (
    <article
      className={`challenge-card ${isOwn ? 'own' : ''} ${skillBlocked ? 'blocked' : ''} ${locked ? 'geo-locked' : ''}`}
    >
      <div
        className="cc-art"
        style={{
          backgroundImage: `linear-gradient(180deg, rgba(7,9,14,.12) 0%, rgba(7,9,14,.46) 48%, rgba(9,13,22,.96) 100%), url("${gameArt(game)}")`,
        }}
      >
        <div className="cc-art-top">
          <span className="cc-game-pill">
            <i style={{ background: game.accent }} />
            {game.name}
          </span>
          <span className={`cc-time ${isOwn ? 'own' : ''}`}>
            {isOwn ? 'YOUR CHALLENGE' : relativeTime(challenge.createdAt)}
          </span>
        </div>
        <div className="cc-art-bottom">
          <span className="cc-format">
            <Swords size={13} />
            {challenge.format}
          </span>
          <span className="cc-platforms">
            {challenge.platforms.map((platform) => (
              <PlatformChip key={platform} platform={platform} className="cc-platform-chip" />
            ))}
          </span>
        </div>
      </div>

      <div className="cc-body">
        <div className="cc-player">
          <Avatar name={creator.username} accent={creator.accent} size={46} />
          <div className="cc-player-copy">
            <div className="cc-name-line">
              <strong>{isOwn ? `${creator.username} (You)` : creator.username}</strong>
              {isNew && <NewPlayerBadge />}
            </div>
            <div className="cc-player-sub">
              <code>{creator.gamertag}</code>
              <span>·</span>
              <span>
                {isOwn
                  ? approvalRequired
                    ? 'your open challenge · approve the joiner'
                    : 'your posted match'
                  : approvalRequired
                    ? 'request to join · creator approves first'
                    : 'click Accept to lock entry'}
              </span>
            </div>
          </div>
          <SrPill sr={creator.sr} />
        </div>

        <div className="cc-rule-row">
          {badge && <span className="cc-format-badge">{badge}</span>}
          {rules.map((rule) => (
            <span key={rule} className="cc-rule-pill">
              {rule}
            </span>
          ))}
          {approvalRequired && (
            <span className="cc-rule-pill approval">
              <ShieldCheck size={11} /> Approval Required
            </span>
          )}
          {isTeamChallenge && (
            <span className="cc-rule-pill approval">
              <Users size={11} /> 2v2 Team · {challenge.teammateUsername ?? 'Teammate'} locked
            </span>
          )}
          {hasRestricted && (
            <span
              className="cc-rule-pill restricted"
              title={`Restricted Teams: ${restrictedTeamsSummary(restrictedTeams)}`}
            >
              <ShieldAlert size={11} /> Restricted Teams
            </span>
          )}
        </div>
        {hasRestricted && (
          <p className="cc-restricted-note">
            <ShieldAlert size={12} /> Restricted Teams —{' '}
            <strong>{restrictedTeamsSummary(restrictedTeams)}</strong> banned from this match.
          </p>
        )}
        {isModerateRisk(game) && (
          <p className="cc-disclaimer">
            <ShieldAlert size={12} /> {disclaimerFor(game)}
          </p>
        )}

        <div className="cc-scout">
          <div>
            <span>RECORD</span>
            <strong>
              {creator.wins}W – {creator.losses}L
            </strong>
          </div>
          <div>
            <span>WIN RATE</span>
            <strong>{formatWinRate(creator.wins, creator.losses)}</strong>
          </div>
          <div>
            <span>FAIR PLAY</span>
            <strong className="emerald">{creator.fairPlayPct}%</strong>
          </div>
          <div className="cc-form">
            <span>LAST 5</span>
            <RecentForm form={creator.recentForm} />
          </div>
        </div>

        <div className="cc-tags">
          <span className={`cc-tag ${challenge.skillRestriction === 'similar' ? 'cyan' : ''}`}>
            {challenge.skillRestriction === 'similar'
              ? `Similar Skill ±${SIMILAR_SKILL_RANGE} SR`
              : 'Open to All Skills'}
          </span>
          <span className="cc-tag">
            {isSportsGame(challenge.game)
              ? 'No ties · Redo the match'
              : `Official tiebreak · ${officialTiebreaker(formatDef)}`}
          </span>
        </div>

        <div className="cc-footer">
          <div className="cc-stakes">
            {isTeamChallenge ? (
              <>
                <div>
                  <span>TOTAL PRIZE POOL</span>
                  <strong>{money(pot)}</strong>
                </div>
                <div>
                  <span>TEAM ENTRY · EACH SIDE</span>
                  <strong>{money(pot / 2)}</strong>
                </div>
                <div>
                  <span>
                    NET TEAM PRIZE · AFTER {pctLabel(settings.h2hFeePct)} FEE · 50/50 SPLIT
                  </span>
                  <strong className="emerald">{money(net)}</strong>
                </div>
              </>
            ) : (
              <>
                <div>
                  <span>ENTRY</span>
                  <strong>{money(challenge.entryFee)}</strong>
                </div>
                <div>
                  <span>NET PRIZE · AFTER {pctLabel(settings.h2hFeePct)} FEE</span>
                  <strong className="emerald">{money(net)}</strong>
                </div>
              </>
            )}
          </div>
          {isOwn ? (
            <Link to={`/matches/${ownMatchId}`} className="btn btn-ghost btn-sm cc-accept">
              <ArrowUpRight size={15} />
              Open Lobby
            </Link>
          ) : locked ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm cc-accept is-locked"
              disabled
              title="Paid H2H Matches are locked for your state. Free ($0) tournaments are available."
            >
              <Lock size={14} />
              {lockLabel}
            </button>
          ) : paused ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm cc-accept is-locked"
              disabled
              title={pauseLabel ?? 'New paid entries are paused for maintenance.'}
            >
              <Lock size={14} />
              Paid Entries Paused
            </button>
          ) : skillBlocked ? (
            <button type="button" className="btn btn-ghost btn-sm cc-accept" disabled>
              <Lock size={14} />
              Outside ±{SIMILAR_SKILL_RANGE} SR
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm cc-accept"
              onClick={() => onAccept(challenge)}
            >
              {actionLabel}
              {approvalRequired ? <UserCheck size={15} /> : <ArrowUpRight size={15} />}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

/**
 * Futuristic in-feed gate shown when the selected game's required linked
 * gamertag is missing. Saving writes straight to the player profile and the
 * live challenge cards appear immediately.
 */
function GamertagGateCard({
  game,
  requirement,
  value,
  error,
  onChange,
  onSubmit,
}: {
  game: GameConfig;
  requirement: GamertagRequirement;
  value: string;
  error: string | null;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <div
      className="gamertag-gate-card"
      style={{ '--gate-accent': game.accent } as CSSProperties}
      role="region"
      aria-labelledby="gamertag-gate-title"
    >
      <div className="gamertag-gate-visual" aria-hidden="true">
        <div className="gamertag-gate-visual-inner">
          <span className="gamertag-gate-icon">
            <Lock size={24} />
          </span>
          <span className="gamertag-gate-emoji">{game.icon}</span>
        </div>
      </div>
      <div className="gamertag-gate-body">
        <span className="eyebrow">
          <KeyRound size={13} /> GAMERTAG REQUIRED // {game.name.toUpperCase()}
        </span>
        <h3 id="gamertag-gate-title">{gamertagGateHeadline(game)}</h3>
        <p className="gate-help">
          You must link your in-game ID before viewing, creating, or accepting matches for this title.
        </p>
        <form className="gamertag-gate-form" onSubmit={onSubmit} noValidate>
          <label className="gamertag-gate-field" htmlFor="gamertag-gate-input">
            <span>{requirement.label.toUpperCase()}</span>
            <span className="gamertag-gate-input-wrap">
              <Gamepad2 size={16} />
              <input
                id="gamertag-gate-input"
                type="text"
                value={value}
                onChange={(event) => onChange(event.target.value)}
                placeholder={requirement.placeholder}
                maxLength={40}
                autoComplete="off"
                spellCheck={false}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? 'gamertag-gate-error' : undefined}
              />
            </span>
          </label>
          <button type="submit" className="btn btn-primary gamertag-gate-submit">
            <ShieldCheck size={16} /> Save &amp; Unlock Matches <ArrowRight size={15} />
          </button>
        </form>
        {error && (
          <p className="gamertag-gate-error" id="gamertag-gate-error" role="alert">
            <AlertTriangle size={13} /> {error}
          </p>
        )}
        <p className="gamertag-gate-foot">
          <ShieldCheck size={12} /> Saved straight to your player profile. The live feed unlocks instantly.
        </p>
      </div>
    </div>
  );
}

export function HeadToHeadPage() {
  const {
    db,
    profile,
    setLinkedAccount,
    acceptChallenge,
    requestChallengeJoin,
    openDeposit,
    toast,
    gameOf,
    formatOf,
    geoAccess,
    checkPaidAccess,
  } = useApp();
  const navigate = useNavigate();
  // /watch "Challenge / Start Match" deep link: /play?game=warzone&mode=challenge
  const [searchParams] = useSearchParams();
  const requestedGameId = searchParams.get('game');
  const requestedGame = db.games.find(
    (game) => game.id === requestedGameId && game.status === 'active',
  );
  const settings = db.settings;
  // Paid H2H permission for the detected state. State-locked disables buttons;
  // VPN / unverified keeps them clickable so the geolocation modal can open.
  const h2hAccess = geoAccess('paid_h2h');
  const h2hStateLocked = h2hAccess.reason === 'state';
  const h2hLockLabel = h2hAccess.allPaidOff ? 'Restricted in Your State' : 'Paid H2H Restricted';
  const [pendingChallenge, setPendingChallenge] = useState<Challenge | null>(null);
  const activeGameIds = useMemo(
    () => db.games.filter((game) => game.status === 'active').map((game) => game.id),
    [db.games],
  );
  const liveQueueTotal = useMemo(
    () => db.games.reduce((sum, game) => sum + game.queueBase, 0),
    [db.games],
  );

  const modeParam = searchParams.get('mode');
  const [setupMode, setSetupMode] = useState<H2hSetupMode>(() =>
    modeParam === 'challenge' ? 'challenge' : 'matchmaking',
  );
  // The arena shows one pane at a time (Open matches or Match setup) at every width.
  // Deep links with ?mode=challenge (e.g. /watch) land straight on Match Setup.
  const [mobilePane, setMobilePane] = useState<'matches' | 'setup'>(() =>
    modeParam === 'challenge' ? 'setup' : 'matches',
  );
  // Keep the tab in sync when the query changes in place: the nav
  // "Head-to-Head" link drops ?mode=challenge while this page stays mounted.
  useEffect(() => {
    setSetupMode(modeParam === 'challenge' ? 'challenge' : 'matchmaking');
    setMobilePane(modeParam === 'challenge' ? 'setup' : 'matches');
  }, [modeParam]);
  const [outgoingRequestId, setOutgoingRequestId] = useState<string | null>(null);
  const initialFeedGame = preferredFeedGame(db.games);
  const [gameF, setGameF] = useState<GameId>(
    () => requestedGame?.id ?? initialFeedGame?.id ?? db.games[0]?.id ?? 'warzone',
  );
  // The live feed opens on "All games" so every open challenge is visible at once.
  const [feedAll, setFeedAll] = useState(() => !requestedGame);
  const [platformF, setPlatformF] = useState<PlatformId | 'all'>('all');
  const [formatF, setFormatF] = useState<FormatFilter>('all');
  const [entryF, setEntryF] = useState<EntryFilter>('all');
  const [skillF, setSkillF] = useState<SkillFilter>('all');
  const [gamertagDraft, setGamertagDraft] = useState('');
  const [gamertagError, setGamertagError] = useState<string | null>(null);

  const selectedGame = gameOf(gameF);
  const supportedPlatforms = supportedPlatformsFor(selectedGame);
  const requirement = gamertagRequirement(selectedGame);
  const currentGamertag = linkedGamertag(profile, selectedGame);
  const feedLocked = !currentGamertag;
  // Only a focused game can lock the feed actions. In "All games" the feed and its
  // Create button stay open; Match Setup shows its own gamertag lock for the focused game.
  const createLocked = !feedAll && feedLocked;

  const gameFormatOptions = useMemo(
    () =>
      Array.from(
        new Set(
          db.h2hFormats
            .filter((format) => format.gameId === selectedGame.id && format.isActive)
            .map((format) => format.name),
        ),
      ),
    [db.h2hFormats, selectedGame.id],
  );
  // In "All games" the entry-fee filter offers every tier used by active formats.
  const entryOptions = useMemo(
    () =>
      Array.from(
        new Set(
          db.h2hFormats
            .filter(
              (format) =>
                format.isActive &&
                (feedAll ? activeGameIds.includes(format.gameId) : format.gameId === selectedGame.id),
            )
            .flatMap((format) => format.entryFeeTiers),
        ),
      ).sort((a, b) => a - b),
    [db.h2hFormats, feedAll, activeGameIds, selectedGame.id],
  );

  // Keep the selected game valid if the Owner removes it live.
  useEffect(() => {
    if (!db.games.some((game) => game.id === gameF)) {
      const next = preferredFeedGame(db.games);
      if (next) {
        setGameF(next.id);
        setPlatformF('all');
        setFormatF('all');
        setEntryF('all');
        setGamertagDraft('');
        setGamertagError(null);
      }
    }
  }, [db.games, gameF]);

  // Keep platform / format / entry valid for the selected game when Owner settings change.
  useEffect(() => {
    if (platformF === 'all') return;
    const supported = supportedPlatformsFor(selectedGame);
    if (!supported.includes(platformF)) setPlatformF('all');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platformF, selectedGame.id, selectedGame.platforms.join('|')]);

  useEffect(() => {
    if (formatF !== 'all' && !gameFormatOptions.includes(formatF)) setFormatF('all');
    if (entryF !== 'all' && !entryOptions.includes(entryF)) setEntryF('all');
  }, [formatF, entryF, gameFormatOptions, entryOptions]);

  const activeFilters =
    (formatF !== 'all' ? 1 : 0) +
    (entryF !== 'all' ? 1 : 0) +
    (skillF !== 'all' ? 1 : 0) +
    (!feedAll && platformF !== 'all' ? 1 : 0);

  const resetFilters = () => {
    setPlatformF('all');
    setFormatF('all');
    setEntryF('all');
    setSkillF('all');
  };

  // Focus the live feed on one game; Match Setup follows the same game.
  const selectGame = (nextId: GameId) => {
    if (nextId !== gameF) {
      setGameF(nextId);
      setPlatformF('all');
      setFormatF('all');
      setEntryF('all');
      setGamertagDraft('');
      setGamertagError(null);
    }
    setFeedAll(false);
  };

  // Back to the full live feed: every game, every platform, every format.
  const showAllGames = () => {
    setFeedAll(true);
    setPlatformF('all');
    setFormatF('all');
    setEntryF('all');
    setSkillF('all');
  };

  const openCountsByGame = useMemo(() => {
    const counts: Record<string, number> = {};
    db.challenges.forEach((challenge) => {
      if (challenge.status === 'open' && activeGameIds.includes(challenge.game)) {
        counts[challenge.game] = (counts[challenge.game] ?? 0) + 1;
      }
    });
    return counts;
  }, [db.challenges, activeGameIds]);

  const totalOpenCount = useMemo(
    () => Object.values(openCountsByGame).reduce((sum, count) => sum + count, 0),
    [openCountsByGame],
  );

  // Games with open challenges now, busiest first — one tap to focus the feed.
  const gamesWithOpenChallenges = useMemo(
    () =>
      db.games
        .filter((game) => activeGameIds.includes(game.id) && (openCountsByGame[game.id] ?? 0) > 0)
        .sort((a, b) => (openCountsByGame[b.id] ?? 0) - (openCountsByGame[a.id] ?? 0)),
    [db.games, activeGameIds, openCountsByGame],
  );

  // Full catalog grouped by category for the "browse all games" select.
  const feedGameGroups = useMemo(() => groupGamesByCategory(db.games), [db.games]);

  const selectedGameOpenCount = openCountsByGame[gameF] ?? 0;

  const challenges = useMemo(() => {
    return db.challenges
      .filter((challenge) => {
        if (challenge.status !== 'open') return false;
        const creator =
          challenge.creatorId === USER_ID ? profile : findPlayer(challenge.creatorId);
        if (!creator) return false;
        // Games in maintenance are hidden from the live feed.
        if (!activeGameIds.includes(challenge.game)) return false;
        if (entryF !== 'all' && challenge.entryFee !== entryF) return false;
        if (skillF === 'similar' && Math.abs(creator.sr - profile.sr) > SIMILAR_SKILL_RANGE) {
          return false;
        }
        // "All games": show every open challenge across the catalog at once.
        if (feedAll) return true;
        if (feedLocked) return false;
        // Focused game: game, platform and format filters follow the selection.
        if (challenge.game !== gameF) return false;
        if (platformF !== 'all' && !challenge.platforms.includes(platformF)) return false;
        if (formatF !== 'all' && challenge.format !== formatF) return false;
        return true;
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  }, [
    db.challenges,
    activeGameIds,
    gameF,
    platformF,
    formatF,
    entryF,
    skillF,
    profile,
    feedLocked,
    feedAll,
  ]);

  // Owner emergency kill-switch: paid entries that need Available Cash are blocked
  // with a maintenance notice. Free and Play-Credit-covered entries stay open.
  const entriesControls = emergencyControlsOf(db.settings);
  const entriesPauseNotice = entriesControls.pauseEntries
    ? breakerNotice(entriesControls, 'pauseEntries')
    : null;

  // Clicking "Accept Match" opens the Entry Confirmation modal first so the
  // player sees the exact Play Credits + Available Cash split before locking in.
  const handleAccept = (challenge: Challenge) => {
    if (entryBreakerBlocks(entriesControls, challenge.entryFee, db.wallet.playCredits)) {
      toast(entriesPauseNotice ?? 'New paid H2H entries are paused for maintenance.', 'warn');
      return;
    }
    const blocked = accountBlockReason(db);
    if (blocked) {
      toast(blocked, 'warn');
      return;
    }
    const challengeGame = gameOf(challenge.game);
    if (!hasLinkedGamertag(profile, challengeGame)) {
      const req = gamertagRequirement(challengeGame);
      toast(
        `Link your ${req.label} to unlock ${challengeGame.name} matches before accepting.`,
        'warn',
      );
      return;
    }
    // Fresh IP + VPN check and state Paid H2H permission before accepting.
    if (!checkPaidAccess('paid_h2h').allowed) return;
    setPendingChallenge(challenge);
  };

  const focusGamertagGate = () => {
    document
      .querySelector('.gamertag-gate-card')
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    window.setTimeout(() => document.getElementById('gamertag-gate-input')?.focus(), 240);
  };

  // Match Setup actions for a locked game jump to that game's feed gate.
  const handleQuickGamertagRequired = (gameId: GameId) => {
    selectGame(gameId);
    setMobilePane('matches');
    toast(gamertagBlockedMessage(gameOf(gameId)), 'warn');
    window.setTimeout(focusGamertagGate, 320);
  };

  const handleSaveGamertag = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const clean = gamertagDraft.trim();
    if (!isValidGamertagInput(gamertagDraft)) {
      setGamertagError(
        clean.length < 2
          ? `Enter a valid ${requirement.label} (at least 2 characters).`
          : `Keep your ${requirement.label} to 40 characters or fewer.`,
      );
      return;
    }
    setLinkedAccount(requirement.key, clean);
    setGamertagDraft('');
    setGamertagError(null);
  };

  // "Create Custom H2H" jumps to the Challenge tab of the H2H Match Setup panel.
  const handleCreateClick = () => {
    if (createLocked) {
      toast(gamertagBlockedMessage(selectedGame), 'warn');
      focusGamertagGate();
      return;
    }
    if (!checkPaidAccess('paid_h2h', { action: 'create_h2h' }).allowed) return;
    setSetupMode('challenge');
    setMobilePane('setup');
    window.setTimeout(() => {
      document.getElementById('h2h-match-setup')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 70);
  };

  const performAccept = (challenge: Challenge) => {
    const result = challenge.approvalRequired
      ? requestChallengeJoin(challenge.id)
      : acceptChallenge(challenge.id);
    if (result.ok && result.pending && result.requestId) {
      setOutgoingRequestId(result.requestId);
      return;
    }
    if (result.ok && result.matchId) {
      const splitNote = result.split
        ? ` (${money(result.split.playCredits)} Play Credits + ${money(result.split.cash)} Available Cash)`
        : '';
      toast(`Match accepted. ${money(challenge.entryFee)} entry locked${splitNote}.`, 'success');
      navigate(`/matches/${result.matchId}`);
      return;
    }
    if (result.reason === 'maintenance') {
      toast(result.message ?? 'New paid H2H entries are paused for maintenance. Free and Play-Credit lobbies remain open.', 'warn');
      return;
    }
    if (result.reason === 'geo') {
      // Geolocation gate blocked the entry; the notice modal explains why.
      return;
    }
    if (result.reason === 'onboarding') return;
    if (result.reason === 'blocked') {
      toast(result.blocked ?? 'Your account cannot accept matches right now.', 'warn');
      return;
    }
    if (result.reason === 'insufficient') {
      toast('Not enough Play Credits or Available Cash. Add funds to accept this challenge.', 'warn');
      openDeposit(
        `Accepting this ${gameOf(challenge.game).shortName} challenge needs ${money(challenge.entryFee)}. Add funds to lock your entry.`,
      );
      return;
    }
    if (result.reason === 'skill') {
      toast(`This challenge is limited to ±${SIMILAR_SKILL_RANGE} SR around the creator.`, 'warn');
      return;
    }
    if (result.reason === 'own') {
      toast('This is your own challenge. Open the lobby to manage it.', 'info');
      return;
    }
    toast('That challenge is no longer available.', 'warn');
  };

  return (
    <div className="page">
      <div className="container duo-dashboard-wrap">
        <TournamentDuoInviteBanner />
      </div>
      <div className="container h2h-launch-checklist-wrap">
        <LaunchChecklist />
      </div>
      <section className="h2h-hero h2h-hero-compact">
        <div className="h2h-hero-bg" style={{ backgroundImage: `url(${heroArena})` }} />
        <div className="h2h-hero-shade" />
        <div className="h2h-hero-inner">
          <div className="hero-top">
            <div className="hero-copy">
              <span className="eyebrow">
                <span className="live-dot" /> SEASON 07 // INSTANT CASH PLAY
              </span>
              <h1>
                DROP IN. <span className="grad-cyan">CLUTCH UP.</span>
                <br />
                <span className="grad-emerald">CLAIM PRIZES.</span>
              </h1>
              <p>
                Pick a game, set your entry fee, get matched by skill. Winner takes the prize pool minus a
                flat {pctLabel(settings.h2hFeePct)} fee.
              </p>
            </div>
            <div className="hero-stats">
              <div className="hero-stat">
                <span className="hero-stat-icon">
                  <Users size={19} />
                </span>
                <div>
                  <strong>{liveQueueTotal.toLocaleString()}</strong>
                  <span>PLAYERS IN QUEUE</span>
                </div>
              </div>
              <div className="hero-stat">
                <span className="hero-stat-icon emerald">
                  <Banknote size={19} />
                </span>
                <div>
                  <strong>$128,450</strong>
                  <span>PAID OUT THIS WEEK</span>
                </div>
              </div>
            </div>
          </div>

          <GeoRestrictionBadge className="h2h-geo-badge" />
          <StreamSelfTestCard />
        </div>
      </section>

      <section className="section h2h-arena-section">
        <div className={`container h2h-arena ${mobilePane === 'setup' ? 'show-setup' : 'show-matches'}`}>
          <div className="h2h-arena-tabs" role="tablist" aria-label="Head-to-head view">
            <button
              type="button"
              role="tab"
              aria-selected={mobilePane === 'matches'}
              className={`h2h-arena-tab ${mobilePane === 'matches' ? 'active' : ''}`}
              onClick={() => setMobilePane('matches')}
            >
              <Swords size={15} />
              Open matches
              <em>{totalOpenCount}</em>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mobilePane === 'setup'}
              className={`h2h-arena-tab ${mobilePane === 'setup' ? 'active' : ''}`}
              onClick={() => setMobilePane('setup')}
            >
              <Gamepad2 size={15} />
              Match setup
            </button>
          </div>

          <div className="h2h-arena-setup">
            <QuickMatchPanel
              mode={setupMode}
              onModeChange={setSetupMode}
              onGamertagRequired={handleQuickGamertagRequired}
              selectedGameId={gameF}
              onGameChange={selectGame}
            />
          </div>

          <div className="h2h-arena-feed">
            <div className="h2h-feed-head">
              <div>
                <span className="eyebrow">
                  <span className="live-dot" /> OPEN CHALLENGES // LIVE FEED
                </span>
                <h2>Pick your opponent.</h2>
                <p>
                  Every open match in one place. Pick a game to narrow the feed, or accept a match
                  right away.
                </p>
              </div>
              <button
                type="button"
                className={`btn btn-primary ${h2hStateLocked || createLocked ? 'is-locked' : ''}`}
                onClick={handleCreateClick}
                disabled={h2hStateLocked || createLocked}
                title={
                  createLocked
                    ? `Link your ${requirement.label} to create ${selectedGame.name} matches.`
                    : h2hStateLocked
                      ? h2hAccess.message
                      : undefined
                }
              >
                {createLocked || h2hStateLocked ? <Lock size={16} /> : <Plus size={17} />}
                {createLocked
                  ? 'Link Gamertag to Create'
                  : h2hStateLocked
                    ? 'Paid H2H Locked'
                    : 'Create Custom H2H'}
              </button>
            </div>

            <div className="h2h-feed-tools glass-panel">
              <div className="h2h-quick-games" role="group" aria-label="Choose a game">
                <button
                  type="button"
                  className={`h2h-quick-game h2h-quick-game-all ${feedAll ? 'active' : ''}`}
                  aria-pressed={feedAll}
                  onClick={showAllGames}
                >
                  <span className="h2h-quick-game-icon" aria-hidden="true">
                    <LayoutGrid size={14} />
                  </span>
                  <span>All games</span>
                  <em>{totalOpenCount}</em>
                </button>
                <label className="h2h-browse-select">
                  <span className="sr-only">Browse all games</span>
                  <select
                    value={feedAll ? '' : gameF}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (!next) showAllGames();
                      else selectGame(next as GameId);
                    }}
                  >
                    <option value="">{feedAll ? 'Browse all games…' : 'All games'}</option>
                    {feedGameGroups.map((group) => (
                      <optgroup key={group.category} label={group.category}>
                        {group.games.map((game) => (
                          <option key={game.id} value={game.id}>
                            {game.name}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                  <ChevronDown size={14} aria-hidden="true" />
                </label>
                {gamesWithOpenChallenges.map((game) => {
                  const count = openCountsByGame[game.id] ?? 0;
                  const active = !feedAll && gameF === game.id;
                  return (
                    <button
                      key={game.id}
                      type="button"
                      aria-pressed={active}
                      className={`h2h-quick-game ${active ? 'active' : ''}`}
                      style={{ '--game-accent': game.accent } as CSSProperties}
                      onClick={() => selectGame(game.id)}
                    >
                      <span className="h2h-quick-game-icon" aria-hidden="true">
                        {game.icon}
                      </span>
                      <span>{game.shortName}</span>
                      <em aria-label={`${count} open challenges`}>{count}</em>
                    </button>
                  );
                })}
              </div>

              <div className="h2h-feed-filters">
                {!feedAll && (
                  <div className="h2h-mini-filter">
                    <span className="h2h-mini-label">PLATFORM</span>
                    <div className="h2h-mini-pills">
                      <FilterPill active={platformF === 'all'} onClick={() => setPlatformF('all')}>
                        Any
                      </FilterPill>
                      {supportedPlatforms.map((platform) => (
                        <FilterPill
                          key={platform}
                          active={platformF === platform}
                          onClick={() => setPlatformF(platform)}
                        >
                          {platform}
                        </FilterPill>
                      ))}
                    </div>
                  </div>
                )}

                {!feedAll && gameFormatOptions.length > 1 && (
                  <label className="h2h-mini-filter">
                    <span className="h2h-mini-label">FORMAT</span>
                    <span className="h2h-mini-select-box">
                      <select
                        value={formatF}
                        onChange={(event) => setFormatF(event.target.value as FormatFilter)}
                        aria-label="Filter by format"
                      >
                        <option value="all">All formats</option>
                        {gameFormatOptions.map((format) => (
                          <option key={format} value={format}>
                            {format}
                          </option>
                        ))}
                      </select>
                      <ChevronDown size={13} aria-hidden="true" />
                    </span>
                  </label>
                )}

                <div className="h2h-mini-filter">
                  <span className="h2h-mini-label">ENTRY FEE</span>
                  <div className="h2h-mini-pills">
                    <FilterPill active={entryF === 'all'} onClick={() => setEntryF('all')}>
                      Any
                    </FilterPill>
                    {entryOptions.map((amount) => (
                      <FilterPill
                        key={amount}
                        active={entryF === amount}
                        onClick={() => setEntryF(amount)}
                      >
                        ${amount}
                      </FilterPill>
                    ))}
                  </div>
                </div>

                <div className="h2h-mini-filter">
                  <span className="h2h-mini-label">SKILL</span>
                  <div className="h2h-mini-pills">
                    <FilterPill active={skillF === 'all'} onClick={() => setSkillF('all')}>
                      All skills
                    </FilterPill>
                    <FilterPill active={skillF === 'similar'} onClick={() => setSkillF('similar')}>
                      <Target size={12} />
                      Similar ±{SIMILAR_SKILL_RANGE} SR
                    </FilterPill>
                  </div>
                </div>

                {activeFilters > 0 && (
                  <button type="button" className="feed-reset h2h-mini-reset" onClick={resetFilters}>
                    <RotateCcw size={12} />
                    Reset ({activeFilters})
                  </button>
                )}
              </div>

              {!feedAll && isModerateRisk(selectedGame) && (
                <p className="tier2-disclaimer" role="note">
                  <ShieldAlert size={14} />
                  <span>
                    <strong>{MODERATE_RISK_LABEL}</strong> — {disclaimerFor(selectedGame)}
                  </span>
                </p>
              )}
            </div>

            <div className="feed-meta">
              {feedAll ? (
                <span className="feed-count">
                  <span className="live-dot" />
                  {challenges.length} OF {totalOpenCount} OPEN CHALLENGES ·{' '}
                  {gamesWithOpenChallenges.length} GAMES LIVE
                </span>
              ) : feedLocked ? (
                <span className="feed-count feed-count-locked">
                  <Lock size={12} /> {selectedGame.shortName.toUpperCase()} FEED LOCKED — LINK{' '}
                  {requirement.label.toUpperCase()}
                </span>
              ) : (
                <span className="feed-count">
                  <span className="live-dot" />
                  {challenges.length} OF {selectedGameOpenCount} {selectedGame.shortName.toUpperCase()} OPEN
                  CHALLENGES
                </span>
              )}
              {!feedAll && (
                <span className={`h2h-id-chip ${feedLocked ? 'missing' : 'linked'}`}>
                  {feedLocked ? <Lock size={12} /> : <ShieldCheck size={12} />}
                  {requirement.label}: {currentGamertag ? <code>{currentGamertag}</code> : 'Not linked'}
                </span>
              )}
              <span className="feed-note">
                All prizes shown after the {pctLabel(settings.h2hFeePct)} platform software fee.
              </span>
            </div>

            {entriesPauseNotice && (
              <div className="ecb-maintenance-banner ecb-inline-banner" role="alert">
                <span className="ecb-maintenance-icon">
                  <AlertTriangle size={19} />
                </span>
                <div>
                  <strong>NEW PAID H2H ENTRIES ARE PAUSED</strong>
                  <span>{entriesPauseNotice}</span>
                  <em>Free and Play-Credit-covered entries remain open. Active in-progress matches finish and settle normally.</em>
                </div>
              </div>
            )}

            {!feedAll && feedLocked ? (
              <GamertagGateCard
                game={selectedGame}
                requirement={requirement}
                value={gamertagDraft}
                error={gamertagError}
                onChange={(value) => {
                  setGamertagDraft(value);
                  if (gamertagError) setGamertagError(null);
                }}
                onSubmit={handleSaveGamertag}
              />
            ) : challenges.length > 0 ? (
              <div className="challenge-grid">
                {challenges.map((challenge) => (
                  <ChallengeCard
                    key={challenge.id}
                    challenge={challenge}
                    profile={profile}
                    game={gameOf(challenge.game)}
                    settings={settings}
                    onAccept={handleAccept}
                    locked={h2hStateLocked}
                    lockLabel={h2hLockLabel}
                    paused={entryBreakerBlocks(entriesControls, challenge.entryFee, db.wallet.playCredits)}
                    pauseLabel={entriesPauseNotice ?? undefined}
                  />
                ))}
              </div>
            ) : (
              <div className="empty-state glass-panel">
                <span className="empty-icon">
                  <Target size={26} />
                </span>
                <h3>
                  {feedAll
                    ? 'No open challenges match those filters.'
                    : selectedGame.status === 'maintenance'
                      ? `${selectedGame.name} is in maintenance.`
                      : `No open ${selectedGame.shortName} challenges match those filters.`}
                </h3>
                <p>Widen your filters or post your own custom match and let opponents come to you.</p>
                <div className="empty-actions">
                  <button type="button" className="btn btn-ghost" onClick={resetFilters}>
                    <RotateCcw size={15} />
                    Reset filters
                  </button>
                  <button
                    type="button"
                    className={`btn btn-primary ${h2hStateLocked ? 'is-locked' : ''}`}
                    onClick={handleCreateClick}
                    disabled={h2hStateLocked}
                    title={h2hStateLocked ? h2hAccess.message : undefined}
                  >
                    {h2hStateLocked ? <Lock size={15} /> : <Plus size={16} />}
                    {h2hStateLocked ? 'Paid H2H Locked' : 'Create Custom H2H'}
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="trust-strip glass-panel">
            <div>
              <span className="trust-icon">
                <ShieldCheck size={17} />
              </span>
              <div>
                <strong>Entries locked on accept</strong>
                <span>Both entry fees are held until the match is confirmed.</span>
              </div>
            </div>
            <div>
              <span className="trust-icon emerald">
                <Percent size={17} />
              </span>
              <div>
                <strong>Flat {pctLabel(settings.h2hFeePct)} platform fee</strong>
                <span>No hidden cuts. Net prize is shown before you accept.</span>
              </div>
            </div>
            <div>
              <span className="trust-icon amber">
                <Clock size={17} />
              </span>
              <div>
                <strong>Dispute review in 24h</strong>
                <span>Upload clips or a timestamped VOD within 10 minutes.</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      <EntryConfirmModal
        open={pendingChallenge !== null}
        onClose={() => setPendingChallenge(null)}
        eyebrow={
          pendingChallenge?.approvalRequired
            ? 'OPEN CHALLENGE // JOIN REQUEST'
            : 'HEAD-TO-HEAD // ENTRY CONFIRMATION'
        }
        title={
          pendingChallenge
            ? pendingChallenge.approvalRequired
              ? `Request to join ${findPlayer(pendingChallenge.creatorId)?.username ?? 'opponent'}'s open challenge?`
              : `Accept ${findPlayer(pendingChallenge.creatorId)?.username ?? 'opponent'}'s challenge?`
            : 'Confirm match entry'
        }
        subtitle={
          pendingChallenge?.approvalRequired
            ? `No entry fee is locked yet. ${findPlayer(pendingChallenge.creatorId)?.username ?? 'The creator'} reviews your Scouting Card and must approve you before the match starts.`
            : 'Your entry locks the moment you confirm. Review exactly how your wallet will be charged.'
        }
        amount={pendingChallenge?.entryFee ?? 0}
        kind="h2h"
        confirmLabel={pendingChallenge?.approvalRequired ? 'Send Join Request' : 'Accept & Lock Entry'}
        onConfirm={() => {
          const target = pendingChallenge;
          setPendingChallenge(null);
          if (target) performAccept(target);
        }}
        meta={
          pendingChallenge ? (
            <div className="ec-meta">
              <div>
                <span>GAME &amp; FORMAT</span>
                <strong>
                  {gameOf(pendingChallenge.game).name} · {pendingChallenge.format}
                </strong>
              </div>
              <div>
                <span>RULE PILLS</span>
                <strong>
                  {(pendingChallenge.formatRules?.length
                    ? pendingChallenge.formatRules
                    : formatRulePills(formatOf(pendingChallenge.game, pendingChallenge.format))
                  ).join(' · ') || '—'}
                </strong>
              </div>
              <div>
                <span>PLATFORM(S)</span>
                <strong>{pendingChallenge.platforms.join(' / ')}</strong>
              </div>
              <div>
                <span>ENTRY FEE</span>
                <strong>
                  {money(pendingChallenge.entryFee)}
                  {pendingChallenge.approvalRequired ? ' · locks on approval' : ''}
                </strong>
              </div>
              <div>
                <span>NET WINNER PRIZE</span>
                <strong className="emerald">
                  {money(h2hNetPayout(h2hPot(pendingChallenge.entryFee), settings))}
                </strong>
              </div>
              <div>
                <span>{isSportsGame(pendingChallenge.game) ? 'TIE RULE' : 'OFFICIAL TIEBREAKER'}</span>
                <strong>
                  {isSportsGame(pendingChallenge.game)
                    ? 'Redo the match'
                    : officialTiebreaker(formatOf(pendingChallenge.game, pendingChallenge.format))}
                </strong>
              </div>
              {pendingChallenge.restrictedTeams && pendingChallenge.restrictedTeams.length > 0 && (
                <div>
                  <span>RESTRICTED TEAMS</span>
                  <strong className="restricted">
                    {restrictedTeamsSummary(pendingChallenge.restrictedTeams)} · Restricted Teams
                  </strong>
                </div>
              )}
              {pendingChallenge.approvalRequired && (
                <div>
                  <span>APPROVAL</span>
                  <strong>Creator approves before fees lock</strong>
                </div>
              )}
            </div>
          ) : null
        }
      >
        {pendingChallenge && (
          <GameRulesPanel
            compact
            gameId={pendingChallenge.game}
            formatName={pendingChallenge.format}
            officialTiebreaker={officialTiebreaker(
              formatOf(pendingChallenge.game, pendingChallenge.format),
            )}
          />
        )}
      </EntryConfirmModal>

      <JoinRequestModal
        requestId={outgoingRequestId}
        onClose={() => setOutgoingRequestId(null)}
      />

      <OnlineMatchPanel />
    </div>
  );
}

/** Waiting room for an approval-required open challenge join request. */
function JoinRequestModal({
  requestId,
  onClose,
}: {
  requestId: string | null;
  onClose: () => void;
}) {
  const { db, profile, formatOf } = useApp();
  const navigate = useNavigate();
  const request = requestId ? db.joinRequests.find((item) => item.id === requestId) : undefined;
  const challenge = request ? db.challenges.find((item) => item.id === request.challengeId) : undefined;
  const creator = request ? findPlayer(request.creatorId) : undefined;
  const approved = request?.status === 'approved' && Boolean(request.matchId);

  useEffect(() => {
    if (!requestId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [requestId, onClose]);

  useEffect(() => {
    if (!approved || !request?.matchId) return;
    const matchId = request.matchId;
    const timer = window.setTimeout(() => {
      onClose();
      navigate(`/matches/${matchId}`);
    }, 900);
    return () => window.clearTimeout(timer);
  }, [approved, request?.matchId, navigate, onClose]);

  if (!requestId) return null;
  if (!request) {
    return createPortal(
      <div className="jr-backdrop" role="presentation">
        <div className="jr-modal glass-panel" role="dialog" aria-modal="true" aria-label="Join request">
          <h3>Join request not found.</h3>
          <div className="jr-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  const formatDef = challenge ? formatOf(challenge.game, challenge.format) : null;
  const rules = challenge
    ? challenge.formatRules?.length
      ? challenge.formatRules
      : formatDef
        ? formatRulePills(formatDef)
        : []
    : [];
  const game = challenge ? db.games.find((item) => item.id === challenge.game) : undefined;
  const restrictedTeams = challenge?.restrictedTeams ?? [];

  return createPortal(
    <div className="jr-backdrop" role="presentation" onClick={onClose}>
      <div
        className="jr-modal glass-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Open challenge join request"
        onClick={(event) => event.stopPropagation()}
      >
        <div className={`jr-status ${request.status}`}>
          {request.status === 'pending' && <Loader2 size={26} className="jr-spin" />}
          {request.status === 'approved' && <CheckCircle2 size={26} />}
          {request.status === 'declined' && <XCircle size={26} />}
        </div>
        <span className="eyebrow">OPEN CHALLENGE // JOIN REQUEST</span>
        {request.status === 'pending' && (
          <>
            <h3>Waiting for {creator?.username ?? 'the creator'} to review your Scouting Card</h3>
            <p className="jr-copy">
              Your <strong>{money(challenge?.entryFee ?? 0)}</strong> entry fee stays unlocked. They
              must approve the opponent who joins before the match starts — you will be taken to the
              match room the moment they approve.
            </p>
          </>
        )}
        {request.status === 'approved' && (
          <>
            <h3>{creator?.username ?? 'The creator'} approved your join request</h3>
            <p className="jr-copy">
              Entry fee locked. Opening your Live Match Room now…
            </p>
          </>
        )}
        {request.status === 'declined' && (
          <>
            <h3>{creator?.username ?? 'The creator'} declined this join request</h3>
            <p className="jr-copy">
              {request.reason ?? 'Your entry fee was not charged.'} No entry fee was locked — feel
              free to request another open challenge.
            </p>
          </>
        )}

        {challenge && game && (
          <div className="jr-summary">
            <div className="jr-summary-top">
              <span className="jr-game">
                <i style={{ background: game.accent }} />
                {game.shortName}
              </span>
              <span className="jr-entry">{money(challenge.entryFee)} entry</span>
            </div>
            <strong className="jr-format">{challenge.format}</strong>
            <div className="jr-pills">
              {rules.map((rule) => (
                <span key={rule} className="h2h-rule-pill">
                  {rule}
                </span>
              ))}
              {restrictedTeams.length > 0 && (
                <span className="h2h-rule-pill restricted">
                  <ShieldAlert size={11} /> Restricted Teams
                </span>
              )}
            </div>
            {restrictedTeams.length > 0 && (
              <p className="cc-restricted-note">
                Restricted Teams — <strong>{restrictedTeamsSummary(restrictedTeams)}</strong>
              </p>
            )}
            <div className="jr-scout">
              <span className="jr-scout-label">YOUR SCOUTING CARD</span>
              <div className="jr-scout-row">
                <strong>{profile.username}</strong>
                <span>
                  {profile.wins}W – {profile.losses}L · {profile.sr} SR · {profile.fairPlayPct}% fair play
                </span>
              </div>
            </div>
          </div>
        )}

        <div className="jr-actions">
          {request.status === 'approved' && request.matchId && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                onClose();
                navigate(`/matches/${request.matchId}`);
              }}
            >
              Open Match Room <ArrowUpRight size={14} />
            </button>
          )}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            {request.status === 'pending' ? 'Close — keep waiting in background' : 'Close'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
