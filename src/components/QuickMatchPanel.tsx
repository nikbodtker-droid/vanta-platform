import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Crosshair,
  Gamepad2,
  Globe2,
  Lock,
  Monitor,
  Radar,
  Search,
  ShieldAlert,
  ShieldCheck,
  Swords,
  Target,
  Users,
  Zap,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import type {
  GameId,
  PlatformId,
  Player,
  QuickMatchConfig,
  SkillRestriction,
} from '../types';
import {
  PLATFORMS,
  SIMILAR_SKILL_RANGE,
  WIDENED_SKILL_RANGE,
  platformsCompatible,
  queueCount,
} from '../data/games';
import {
  MODERATE_RISK_LABEL,
  disclaimerFor,
  isModerateRisk,
  restrictedTeamsSummary,
} from '../data/gameCatalog';
import { MOCK_PLAYERS } from '../data/seed';
import { h2hNetPayout, h2hPot, pctLabel } from '../lib/fees';
import { emergencyControlsOf, entryPausedNotice } from '../lib/emergency';
import { h2hFeeTiers, isTeamFormat, teamPotMath } from '../lib/teamMatch';
import {
  gamertagBlockedMessage,
  gamertagRequirement,
  hasLinkedGamertag,
} from '../lib/gamertags';
import {
  formatBadge,
  formatByName,
  formatMetaOf,
  formatRulePills,
  formatsForGame,
  gameArt,
  groupGamesByCategory,
  officialTiebreaker,
} from '../lib/platform';
import { money, round2, timerClock } from '../lib/format';
import { isSportsGame } from '../lib/rulebooks';
import { useNow } from '../hooks/useNow';
import { ScoutingModal } from './ScoutingModal';
import { TeamBreakdownCard } from './TeamBreakdownCard';
import { TeamMatchModal, type TeamMatchCreatedInfo } from './TeamMatchModal';

export type H2hSetupMode = 'matchmaking' | 'challenge';

interface QueueState {
  startedAt: number;
  expanded: boolean;
  widenAt: number | null;
}

function pickOpponent(
  range: number,
  excludeIds: string[],
  config: QuickMatchConfig,
  userSr: number,
): Player | null {
  const candidates = MOCK_PLAYERS.filter((player) => {
    if (excludeIds.includes(player.id)) return false;
    if (!platformsCompatible(config.platform, player.platform)) return false;
    if (range >= 9999) return true;
    return Math.abs(player.sr - userSr) <= range;
  });
  candidates.sort((a, b) => Math.abs(a.sr - userSr) - Math.abs(b.sr - userSr));
  return candidates[0] ?? null;
}

function PlatformGlyph({ platform, size = 14 }: { platform: PlatformId; size?: number }) {
  if (platform === 'PC') return <Monitor size={size} />;
  if (platform === 'Crossplay') return <Globe2 size={size} />;
  return <Gamepad2 size={size} />;
}

export function QuickMatchPanel({
  mode: controlledMode,
  onModeChange,
  onGamertagRequired,
  selectedGameId = null,
  onGameChange,
}: {
  mode?: H2hSetupMode;
  onModeChange?: (mode: H2hSetupMode) => void;
  onGamertagRequired?: (gameId: GameId) => void;
  /** Game focused in the live feed — Match Setup starts on it and follows feed changes. */
  selectedGameId?: GameId | null;
  /** Called when the player picks another game in Match Setup. */
  onGameChange?: (gameId: GameId) => void;
} = {}) {
  const {
    profile,
    db,
    acceptQuickMatch,
    createCustomMatch,
    openDeposit,
    toast,
    gameOf,
    formatsOf,
    formatOf,
    geoAccess,
    checkPaidAccess,
  } = useApp();
  const navigate = useNavigate();

  const [innerMode, setInnerMode] = useState<H2hSetupMode>('matchmaking');
  const setupMode = controlledMode ?? innerMode;
  const setSetupMode = (next: H2hSetupMode) => {
    if (onModeChange) onModeChange(next);
    else setInnerMode(next);
  };

  const [config, setConfig] = useState<QuickMatchConfig>(() => {
    const initialGame =
      db.games.find((item) => item.id === selectedGameId && item.status === 'active') ??
      db.games.find((item) => item.id === 'warzone' && item.status === 'active') ??
      db.games[0];
    const gameId = initialGame?.id ?? 'warzone';
    const firstFormat = formatsForGame(db.h2hFormats, gameId)[0];
    const tiers = firstFormat?.entryFeeTiers ?? [5, 10, 25, 50, 100];
    return {
      game: gameId,
      platform: initialGame?.platforms[0] ?? 'Crossplay',
      format: firstFormat?.name ?? '1v1 Kill Race',
      entryFee: tiers.includes(25) ? 25 : tiers[0],
      mode: 'balanced',
      restrictedTeams: [],
    };
  });
  const [restrictedOn, setRestrictedOn] = useState(false);
  const [openChallenge, setOpenChallenge] = useState(true);
  const [skillRestriction, setSkillRestriction] = useState<SkillRestriction>('all');

  const [queue, setQueue] = useState<QueueState | null>(null);
  const [foundOpponent, setFoundOpponent] = useState<Player | null>(null);
  const [foundConfig, setFoundConfig] = useState<QuickMatchConfig | null>(null);
  const [teamModal, setTeamModal] = useState<{ intent: H2hSetupMode } | null>(null);

  const excludeRef = useRef<string[]>([]);
  const foundRef = useRef(false);
  const now = useNow(queue ? 120 : 60_000);

  const elapsed = queue ? Math.max(0, (now - queue.startedAt) / 1000) : 0;
  const searching = Boolean(queue);
  const mode = config.mode;
  const widened = mode === 'any' ? true : Boolean(queue?.expanded) || elapsed >= 15;
  const range = mode === 'any' ? 9999 : widened ? WIDENED_SKILL_RANGE : SIMILAR_SKILL_RANGE;
  const rangeLabel = mode === 'any' ? 'ALL SKILL' : `±${range} SR`;
  const game = gameOf(config.game);
  const formatConfig = formatOf(config.game, config.format);
  const is2v2 = isTeamFormat(formatConfig);
  const feeTiers = h2hFeeTiers(formatConfig.entryFeeTiers, formatConfig);
  const activeGames = db.games.filter((item) => item.status === 'active');
  const gameList = activeGames.length ? activeGames : db.games;
  // Group the Master Game Catalog by category for the game select.
  const gameGroups = groupGamesByCategory(gameList);
  const gamePlatforms = game.platforms.length ? game.platforms : PLATFORMS;
  const totalInQueue = db.games.reduce((sum, item) => sum + item.queueBase, 0);
  const queueSize = queueCount(config.game, config.format, config.mode, game.queueBase);
  const liveQueue = Math.max(24, Math.round(queueSize * 0.72));
  // 2v2: selected tier is the Total Prize Pool; 1v1 keeps the existing prize-pool math.
  const teamMath = is2v2 ? teamPotMath(config.entryFee, db.settings) : null;
  const winAmount = teamMath
    ? teamMath.netTeamWinnings
    : h2hNetPayout(h2hPot(config.entryFee), db.settings);
  const requiredGamertag = gamertagRequirement(game);
  const gameLocked = !hasLinkedGamertag(profile, game);
  const accountLabel = requiredGamertag.label;
  const showRestrictedTeams = Boolean(
    formatConfig.supportsRestrictedTeams &&
      game.restrictedTeamsEnabled &&
      (game.restrictedTeams?.length ?? 0) > 0,
  );
  const restrictedLabel = restrictedTeamsSummary(game.restrictedTeams ?? []);
  const effectiveRestricted =
    showRestrictedTeams && restrictedOn ? [...(game.restrictedTeams ?? [])] : [];

  // State-locked = Paid H2H OFF for the detected state (buttons disabled).
  // VPN / unverified = buttons stay clickable so the geo notice modal can explain the block.
  const h2hAccess = geoAccess('paid_h2h');
  const h2hStateLocked = h2hAccess.reason === 'state';
  const entryPauseNotice = entryPausedNotice(emergencyControlsOf(db.settings), config.entryFee, db.wallet);
  const entryPaused = entryPauseNotice !== null;
  const h2hGeoPending =
    h2hAccess.reason === 'vpn' ||
    h2hAccess.reason === 'unverified' ||
    h2hAccess.reason === 'gps_mismatch';

  const startQueue = (expanded: boolean) => {
    foundRef.current = false;
    setFoundOpponent(null);
    setFoundConfig(null);
    setQueue({
      startedAt: Date.now(),
      expanded,
      widenAt: expanded ? 0 : null,
    });
  };

  // Expanding Elo / SR search window: ±150 SR (0–15s) → ±350 SR (15–30s).
  useEffect(() => {
    if (!queue || foundRef.current) return;
    const isAny = config.mode === 'any';

    // Balanced Skill stays inside ±150 SR for the full 0–15s window, then widens.
    if (!isAny && !queue.expanded) {
      if (elapsed >= 15) {
        setQueue((prev) =>
          prev && !prev.expanded ? { ...prev, expanded: true, widenAt: 15 } : prev,
        );
      }
      return;
    }

    const findAt = isAny ? 3.2 : (queue.widenAt ?? 15) + 1.8;
    if (elapsed < findAt) return;

    const rangeNow = isAny ? 9999 : WIDENED_SKILL_RANGE;
    const opponent = pickOpponent(rangeNow, excludeRef.current, config, profile.sr);
    if (opponent) {
      foundRef.current = true;
      const restrictedNow =
        formatConfig.supportsRestrictedTeams && game.restrictedTeamsEnabled && restrictedOn
          ? [...(game.restrictedTeams ?? [])]
          : [];
      setFoundConfig({ ...config, restrictedTeams: restrictedNow });
      setFoundOpponent(opponent);
      setQueue(null);
    }
  }, [elapsed, queue, config, profile.sr, formatConfig, game, restrictedOn]);

  // Keep format and entry fee valid when an admin edits games or formats live.
  useEffect(() => {
    const available = formatsForGame(db.h2hFormats, config.game);
    const current = available.find((item) => item.name === config.format);
    if (current) {
      const allowed = h2hFeeTiers(current.entryFeeTiers, current);
      if (allowed.length > 0 && !allowed.includes(config.entryFee)) {
        setConfig((prev) => ({
          ...prev,
          entryFee: allowed.includes(25) ? 25 : allowed[0],
        }));
      }
      return;
    }
    const next = available[0];
    if (next) {
      const allowed = h2hFeeTiers(next.entryFeeTiers, next);
      setConfig((prev) => ({
        ...prev,
        format: next.name,
        entryFee: allowed.includes(prev.entryFee) ? prev.entryFee : allowed[0] ?? prev.entryFee,
      }));
    }
  }, [db.h2hFormats, config.game, config.format, config.entryFee]);

  // Keep the selected platform valid for the chosen game when the Owner edits platforms live.
  useEffect(() => {
    const record = db.games.find((item) => item.id === config.game);
    const supported = record && record.platforms.length ? record.platforms : PLATFORMS;
    if (!supported.includes(config.platform)) {
      setConfig((prev) => ({ ...prev, platform: supported[0] ?? 'Crossplay' }));
    }
  }, [db.games, config.game, config.platform]);

  // Restricted Teams resets whenever the game or format card changes.
  useEffect(() => {
    setRestrictedOn(false);
  }, [config.game, config.format]);

  const handleGameChange = (gameId: GameId) => {
    const nextGame = gameOf(gameId);
    const available = formatsForGame(db.h2hFormats, gameId);
    const preferred = available.find((item) => item.name === config.format) ?? available[0];
    const supported = nextGame.platforms.length ? nextGame.platforms : PLATFORMS;
    const nextPlatform = supported.includes(config.platform)
      ? config.platform
      : supported[0] ?? 'Crossplay';
    setRestrictedOn(false);
    const preferredTiers = preferred ? h2hFeeTiers(preferred.entryFeeTiers, preferred) : [];
    setConfig((prev) => ({
      ...prev,
      game: gameId,
      platform: nextPlatform,
      format: preferred?.name ?? prev.format,
      entryFee: preferredTiers.includes(prev.entryFee)
        ? prev.entryFee
        : preferredTiers[0] ?? prev.entryFee,
    }));
  };

  // Sync the setup game when the live feed selects another game (e.g. a quick game chip).
  useEffect(() => {
    if (!selectedGameId || selectedGameId === config.game) return;
    if (!activeGames.some((item) => item.id === selectedGameId)) return;
    handleGameChange(selectedGameId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGameId]);

  const handleFormatChange = (name: string) => {
    const nextFormat = formatByName(db.h2hFormats, config.game, name);
    setRestrictedOn(false);
    const allowed = h2hFeeTiers(nextFormat.entryFeeTiers, nextFormat);
    setConfig((prev) => ({
      ...prev,
      format: name,
      entryFee: allowed.includes(prev.entryFee) ? prev.entryFee : allowed[0] ?? prev.entryFee,
    }));
  };

  const handleFind = () => {
    if (gameLocked) {
      toast(gamertagBlockedMessage(game), 'warn');
      onGamertagRequired?.(config.game);
      return;
    }
    // Before a paid H2H queue entry: fresh IP + VPN check and state Paid H2H permission.
    if (!checkPaidAccess('paid_h2h', { action: 'accept_h2h' }).allowed) return;
    // 2v2: open the Match Creation Modal to pick a teammate and payment/prize split.
    if (is2v2) {
      setTeamModal({ intent: 'matchmaking' });
      return;
    }
    // Wallet check spans all spendable buckets: Play Credits first, then Available Cash.
    if ((db.wallet.unplayedDeposit ?? 0) + db.wallet.playCredits + db.wallet.available < config.entryFee) {
      toast('Heads up: your Play Credits + Available Cash are below this entry. You can still scout an opponent first.', 'info');
    }
    excludeRef.current = [];
    startQueue(false);
  };

  const handleExpandNow = () => {
    if (!queue || queue.expanded) return;
    setQueue({ ...queue, expanded: true, widenAt: elapsed });
    toast('Search window widened to ±350 SR.', 'info');
  };

  const handleCancel = () => {
    setQueue(null);
    excludeRef.current = [];
  };

  const handleAccept = () => {
    if (!foundOpponent || !foundConfig) return;
    const opponent = foundOpponent;
    const matchConfig = foundConfig;
    const liveGame = gameOf(matchConfig.game);
    if (!hasLinkedGamertag(profile, liveGame)) {
      toast(gamertagBlockedMessage(liveGame), 'warn');
      setFoundOpponent(null);
      setFoundConfig(null);
      onGamertagRequired?.(matchConfig.game);
      return;
    }
    const result = acceptQuickMatch(matchConfig, opponent);
    setFoundOpponent(null);
    setFoundConfig(null);
    if (result.ok && result.matchId) {
      excludeRef.current = [];
      const splitNote = result.split
        ? ` (${money(result.split.playCredits)} Play Credits + ${money(result.split.cash)} Available Cash)`
        : '';
      toast(`Match locked vs ${opponent.username}. ${money(matchConfig.entryFee)} entry deducted${splitNote}.`, 'success');
      navigate(`/matches/${result.matchId}`);
    } else if (result.reason === 'maintenance') {
      toast(result.message ?? 'New paid H2H entries are paused for maintenance. Free and Play-Credit lobbies remain open.', 'warn');
    } else if (result.reason === 'geo') {
      // Geolocation gate blocked the entry; the notice modal explains why.
    } else if (result.reason === 'onboarding') {
      // Pre-Play Onboarding Gate modal is now open.
    } else if (result.reason === 'blocked') {
      toast(result.blocked ?? 'Your account cannot enter matches right now.', 'warn');
    } else if (result.reason === 'insufficient') {
      toast('Not enough Play Credits or Available Cash. Add funds to lock your entry.', 'warn');
      openDeposit(
        `Your ${formatMetaOf(formatByName(db.h2hFormats, matchConfig.game, matchConfig.format)).label} entry needs ${money(matchConfig.entryFee)}. Add funds to lock this matchup.`,
      );
    } else {
      toast('Could not lock this match. Try searching again.', 'error');
    }
  };

  const handleDecline = (auto = false) => {
    if (foundOpponent) {
      excludeRef.current = [...excludeRef.current, foundOpponent.id];
    }
    setFoundOpponent(null);
    setFoundConfig(null);
    if (auto) {
      toast('Accept window expired. Search widened to ±350 SR — finding a new opponent.', 'warn');
    } else {
      toast('Search widened to ±350 SR. Looking for a new opponent.', 'info');
    }
    startQueue(true);
  };

  const handlePostChallenge = () => {
    if (gameLocked) {
      toast(gamertagBlockedMessage(game), 'warn');
      onGamertagRequired?.(config.game);
      return;
    }
    // Before posting a paid H2H challenge: fresh IP + VPN check and state Paid H2H permission.
    if (!checkPaidAccess('paid_h2h', { action: 'create_h2h' }).allowed) return;
    // 2v2: open the Match Creation Modal to pick a teammate and payment/prize split.
    if (is2v2) {
      setTeamModal({ intent: 'challenge' });
      return;
    }
    const result = createCustomMatch({
      game: config.game,
      platforms: [config.platform],
      format: config.format,
      entryFee: config.entryFee,
      skillRestriction,
      approvalRequired: openChallenge,
      restrictedTeams: effectiveRestricted,
    });
    if (result.ok && result.matchId) {
      const splitNote = result.split
        ? ` (${money(result.split.playCredits)} Play Credits + ${money(result.split.cash)} Available Cash)`
        : '';
      toast(
        openChallenge
          ? `Open challenge posted. ${money(config.entryFee)} entry reserved${splitNote}. You approve the opponent who joins before the match starts.`
          : `Challenge posted. ${money(config.entryFee)} entry reserved${splitNote}. The first opponent to accept locks the match instantly.`,
        'success',
      );
      navigate(`/matches/${result.matchId}`);
      return;
    }
    if (result.reason === 'maintenance') {
      toast(result.message ?? 'New paid H2H entries are paused for maintenance. Free and Play-Credit lobbies remain open.', 'warn');
      return;
    }
    if (result.reason === 'geo') return;
    if (result.reason === 'onboarding') return;
    if (result.reason === 'blocked') {
      toast(result.blocked ?? 'Your account cannot post challenges right now.', 'warn');
      return;
    }
    if (result.reason === 'insufficient') {
      toast('Not enough Play Credits or Available Cash. Add funds to post this challenge.', 'warn');
      openDeposit(
        `Posting this ${game.shortName} challenge needs ${money(config.entryFee)}. Add funds to reserve your entry.`,
      );
      return;
    }
    toast('Could not post this challenge. Check the format and entry amount.', 'error');
  };

  const handleTeamCreated = (info: TeamMatchCreatedInfo) => {
    setTeamModal(null);
    setConfig((prev) => ({ ...prev, entryFee: info.pot }));
    toast(
      `2v2 match created — PENDING_TEAMMATE. ${money(info.captainPaid)} deducted from your wallet. Invite sent to ${info.teammateName} (15-min timer).`,
      'success',
    );
    navigate(`/matches/${info.matchId}?invite=1`);
  };

  const setField = <K extends keyof QuickMatchConfig>(key: K, value: QuickMatchConfig[K]) => {
    setConfig((prev) => ({ ...prev, [key]: value }));
  };

  const geoNotes = h2hStateLocked ? (
    <p className="mm-geo-lock-note" role="note">
      <Lock size={13} />{' '}
      {h2hAccess.siteBlocked
        ? 'Region Restricted — the site is not available in your state.'
        : h2hAccess.message}
    </p>
  ) : h2hGeoPending ? (
    <p className="mm-geo-lock-note warn" role="note">
      <ShieldAlert size={13} />{' '}
      {h2hAccess.reason === 'vpn'
        ? 'VPN / proxy detected — disable it to play paid H2H.'
        : h2hAccess.message}
    </p>
  ) : null;

  return (
    <>
      <div
        id="h2h-match-setup"
        className={`mm-console ${searching ? 'is-searching' : ''}`}
      >
        <div className="mm-console-head">
          <div className="mm-console-id">
            <span className="live-dot" />
            <span>H2H MATCH SETUP</span>
            <span className="mm-slash">//</span>
            <span>
              {searching
                ? 'SEARCHING'
                : setupMode === 'challenge'
                  ? 'CHALLENGE'
                  : 'MATCHMAKING'}
            </span>
          </div>
          <div className="mm-console-meta">
            <span className="mm-hide-sm">SEASON 07</span>
            <span className="mm-hide-sm">·</span>
            <span>{totalInQueue.toLocaleString()} PLAYERS IN QUEUE</span>
            <span className="mm-secure">SKILL-BASED · 18+</span>
          </div>
        </div>

        {entryPauseNotice && (
          <div className="ecb-maintenance-banner ecb-inline-banner" role="alert">
            <span className="ecb-maintenance-icon">
              <AlertTriangle size={19} />
            </span>
            <div>
              <strong>NEW PAID H2H ENTRIES ARE PAUSED</strong>
              <span>{entryPauseNotice}</span>
              <em>Free and Play-Credit-covered entries remain open. Active in-progress matches finish and settle normally.</em>
            </div>
          </div>
        )}

        {!searching && (
          <div className="mm-body h2h-setup-body">
            <div className="h2h-setup-tabs" role="tablist" aria-label="H2H match setup mode">
              <button
                type="button"
                role="tab"
                id="h2h-tab-matchmaking"
                aria-selected={setupMode === 'matchmaking'}
                aria-controls="h2h-setup-panel"
                className={`h2h-setup-tab ${setupMode === 'matchmaking' ? 'active' : ''}`}
                onClick={() => setSetupMode('matchmaking')}
              >
                <span className="h2h-setup-tab-icon">
                  <Radar size={17} />
                </span>
                <span className="h2h-setup-tab-copy">
                  <strong>Matchmaking</strong>
                  <em>Auto-match by skill · entry locks on accept</em>
                </span>
                {setupMode === 'matchmaking' && <Check size={16} className="h2h-setup-tab-check" />}
              </button>
              <button
                type="button"
                role="tab"
                id="h2h-tab-challenge"
                aria-selected={setupMode === 'challenge'}
                aria-controls="h2h-setup-panel"
                className={`h2h-setup-tab ${setupMode === 'challenge' ? 'active' : ''}`}
                onClick={() => setSetupMode('challenge')}
              >
                <span className="h2h-setup-tab-icon">
                  <Swords size={17} />
                </span>
                <span className="h2h-setup-tab-copy">
                  <strong>Challenge</strong>
                  <em>Post your own challenge · you set the terms</em>
                </span>
                {setupMode === 'challenge' && <Check size={16} className="h2h-setup-tab-check" />}
              </button>
            </div>

            <div
              id="h2h-setup-panel"
              role="tabpanel"
              aria-labelledby={setupMode === 'matchmaking' ? 'h2h-tab-matchmaking' : 'h2h-tab-challenge'}
              className="h2h-setup-panel"
            >
              <div className="h2h-setup-top">
                <div className="mm-field mm-field-game">
                  <label className="mm-label" htmlFor="mm-game">
                    GAME
                  </label>
                  <div
                    className="mm-game-box"
                    style={{
                      backgroundImage: `linear-gradient(90deg, rgba(7,9,14,.94) 0%, rgba(7,9,14,.72) 55%, rgba(7,9,14,.28) 100%), url("${gameArt(game)}")`,
                    }}
                  >
                    <span className="mm-game-thumb">
                      <img src={gameArt(game)} alt="" />
                    </span>
                    <div className="mm-game-copy">
                      <strong>{game.name}</strong>
                      <span>{game.genre}</span>
                    </div>
                    <ChevronDown size={16} className="mm-select-chevron" />
                    <select
                      id="mm-game"
                      value={config.game}
                      onChange={(event) => {
                        handleGameChange(event.target.value);
                        onGameChange?.(event.target.value);
                      }}
                    >
                      {gameGroups.length > 1 ? (
                        gameGroups.map((group) => (
                          <optgroup key={group.category} label={group.category}>
                            {group.games.map((item) => (
                              <option key={item.id} value={item.id}>
                                {item.name}
                              </option>
                            ))}
                          </optgroup>
                        ))
                      ) : (
                        gameList.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
                          </option>
                        ))
                      )}
                    </select>
                  </div>
                </div>

                <div className="mm-field h2h-platform-field">
                  <span className="mm-label">PLATFORM</span>
                  <div className="h2h-platform-pills" role="radiogroup" aria-label="Platform">
                    {gamePlatforms.map((platform) => (
                      <button
                        key={platform}
                        type="button"
                        role="radio"
                        aria-checked={config.platform === platform}
                        className={`h2h-platform-pill ${config.platform === platform ? 'active' : ''}`}
                        onClick={() => setField('platform', platform)}
                      >
                        <PlatformGlyph platform={platform} />
                        {platform}
                        {config.platform === platform && <Check size={12} strokeWidth={3} />}
                      </button>
                    ))}
                  </div>
                  <span className="h2h-account-note">
                    <Crosshair size={12} /> Requires <strong>{accountLabel}</strong>
                  </span>
                </div>
              </div>

              {isModerateRisk(game) && (
                <p className="tier2-disclaimer" role="note">
                  <ShieldAlert size={14} />
                  <span>
                    <strong>{MODERATE_RISK_LABEL}</strong> — {disclaimerFor(game)}
                  </span>
                </p>
              )}

              <div className="h2h-setup-block">
                <div className="h2h-block-head">
                  <div>
                    <span className="mm-label">FORMAT</span>
                    <p className="h2h-block-hint">
                      Choose a format card — the rule pills show the exact lobby rules.
                    </p>
                  </div>
                  <span className="h2h-block-count">
                    {formatsOf(config.game).length} FORMAT
                    {formatsOf(config.game).length === 1 ? '' : 'S'}
                  </span>
                </div>
                <div className="h2h-format-grid" role="radiogroup" aria-label="Match format">
                  {formatsOf(config.game).map((format) => {
                    const active = format.name === config.format;
                    const pills = formatRulePills(format);
                    return (
                      <button
                        key={format.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`h2h-format-card ${active ? 'active' : ''}`}
                        onClick={() => handleFormatChange(format.name)}
                      >
                        <span className="h2h-format-radio" aria-hidden="true">
                          {active && <Check size={12} strokeWidth={3} />}
                        </span>
                        <span className="h2h-format-main">
                          <span className="h2h-format-badge-row">
                            <span className={`h2h-format-badge ${format.badge ? '' : 'ghost'}`}>
                              {formatBadge(format) || 'FORMAT'}
                            </span>
                            {format.supportsRestrictedTeams && (
                              <span className="h2h-format-flag">
                                <ShieldAlert size={11} /> Restricted Teams option
                              </span>
                            )}
                          </span>
                          <strong className="h2h-format-name">{format.name}</strong>
                          {format.description && (
                            <span className="h2h-format-desc">{format.description}</span>
                          )}
                          {pills.length > 0 && (
                            <span className="h2h-rule-pills">
                              {pills.map((pill) => (
                                <span key={pill} className="h2h-rule-pill">
                                  {pill}
                                </span>
                              ))}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {showRestrictedTeams && (
                <div className="h2h-additional-rules">
                  <div className="h2h-additional-head">
                    <span className="h2h-additional-icon">
                      <ShieldAlert size={16} />
                    </span>
                    <div>
                      <span className="h2h-additional-eyebrow">ADDITIONAL RULES</span>
                      <strong>Optional restrictions for {formatConfig.name}</strong>
                    </div>
                  </div>
                  <label className={`h2h-restricted-toggle ${restrictedOn ? 'active' : ''}`}>
                    <input
                      type="checkbox"
                      checked={restrictedOn}
                      onChange={(event) => setRestrictedOn(event.target.checked)}
                    />
                    <span className="h2h-checkbox-visual" aria-hidden="true">
                      {restrictedOn && <Check size={13} strokeWidth={3} />}
                    </span>
                    <span className="h2h-restricted-copy">
                      <strong>Restricted Teams</strong>
                      <em>{restrictedLabel}</em>
                      <span>
                        When checked, both teams are banned from the match. A Restricted Teams rule
                        badge appears on the Open Challenge card and inside the Live Match Room.
                      </span>
                    </span>
                    <span className={`h2h-restricted-pill ${restrictedOn ? 'on' : ''}`}>
                      {restrictedOn ? 'ACTIVE' : 'OPTIONAL'}
                    </span>
                  </label>
                </div>
              )}

              <div className="mm-field mm-field-entry">
                <span className="mm-label">{is2v2 ? 'TOTAL PRIZE POOL' : 'ENTRY AMOUNT'}</span>
                <div
                  className={`mm-entry-pills ${is2v2 ? 'team-pot-pills' : ''}`}
                  role="group"
                  aria-label={is2v2 ? 'Total Prize Pool' : 'Entry amount'}
                >
                  {feeTiers.map((amount) => (
                    <button
                      key={amount}
                      type="button"
                      className={`mm-entry-pill ${config.entryFee === amount ? 'active' : ''}`}
                      onClick={() => setField('entryFee', amount)}
                      aria-pressed={config.entryFee === amount}
                    >
                      ${amount}
                    </button>
                  ))}
                </div>
                {is2v2 && teamMath ? (
                  <TeamBreakdownCard
                    eyebrow="2V2 ENTRY BREAKDOWN"
                    rows={[
                      {
                        label: 'Total Prize Pool',
                        value: money(teamMath.totalPot),
                        hint: `Each team puts up ${money(teamMath.teamEntry)} (2 teams)`,
                      },
                      {
                        label: `Platform Fee (${pctLabel(db.settings.h2hFeePct)})`,
                        value: `−${money(teamMath.fee)}`,
                        hint: `${pctLabel(db.settings.h2hFeePct)} of the ${money(teamMath.totalPot)} total prize pool`,
                        tone: 'amber',
                      },
                      {
                        label: 'Net Team Prize',
                        value: money(teamMath.netTeamWinnings),
                        hint: `${money(teamMath.totalPot)} − ${money(teamMath.fee)} fee to the winning team`,
                        tone: 'emerald',
                      },
                    ]}
                    note={`Total Prize Pool = both teams' entries. After the ${pctLabel(db.settings.h2hFeePct)} platform fee, the winning team takes the Net Team Prize. Split Entry splits it 50/50 (${money(round2(teamMath.netTeamWinnings / 2))} each); Single Payer lets the Captain cover the team entry and set a custom prize split that the teammate must accept.`}
                  />
                ) : (
                  <div className="h2h-payout-line">
                    <span>
                      WINNER PRIZE <strong className="emerald">{money(winAmount)}</strong>
                    </span>
                    <span>
                      PRIZE POOL <strong>{money(h2hPot(config.entryFee))}</strong>
                    </span>
                    <span>
                      FEE <strong>{pctLabel(db.settings.h2hFeePct)}</strong>
                    </span>
                  </div>
                )}
              </div>

              {setupMode === 'matchmaking' ? (
                <div className="mm-row mm-row-mode">
                  <div className="mm-mode-block">
                    <span className="mm-label">MATCHMAKING MODE</span>
                    <div className="mm-mode-toggle" role="group" aria-label="Matchmaking mode">
                      <button
                        type="button"
                        className={`mm-mode ${config.mode === 'balanced' ? 'active' : ''}`}
                        onClick={() => setField('mode', 'balanced')}
                        aria-pressed={config.mode === 'balanced'}
                      >
                        <span className="mm-mode-icon">
                          <Target size={18} />
                        </span>
                        <span className="mm-mode-copy">
                          <span className="mm-mode-title">
                            Balanced Skill <BadgeRecommended />
                          </span>
                          <span className="mm-mode-sub">Starts ±150 SR · widens to ±350 SR</span>
                        </span>
                        {config.mode === 'balanced' && <Check size={17} className="mm-mode-check" />}
                      </button>
                      <button
                        type="button"
                        className={`mm-mode ${config.mode === 'any' ? 'active' : ''}`}
                        onClick={() => setField('mode', 'any')}
                        aria-pressed={config.mode === 'any'}
                      >
                        <span className="mm-mode-icon amber">
                          <Zap size={18} />
                        </span>
                        <span className="mm-mode-copy">
                          <span className="mm-mode-title">
                            Any Skill <span className="mode-tag fastest">FASTEST</span>
                          </span>
                          <span className="mm-mode-sub">Open skill range · fastest queue</span>
                        </span>
                        {config.mode === 'any' && <Check size={17} className="mm-mode-check" />}
                      </button>
                    </div>
                  </div>

                  <div className="mm-cta-block">
                    {geoNotes}
                    <button
                      type="button"
                      className={`btn btn-primary btn-find ${h2hStateLocked || gameLocked || entryPaused ? 'is-locked' : ''}`}
                      onClick={handleFind}
                      disabled={h2hStateLocked || entryPaused}
                      title={
                        entryPaused
                          ? entryPauseNotice ?? 'New paid entries are paused for maintenance.'
                          : gameLocked
                            ? `Link your ${requiredGamertag.label} to unlock ${game.name} matches.`
                            : h2hStateLocked
                              ? h2hAccess.message
                              : undefined
                      }
                    >
                        <span className="btn-find-icon">
                          {h2hStateLocked || gameLocked ? (
                            <Lock size={19} strokeWidth={2.4} />
                          ) : is2v2 ? (
                            <Users size={20} strokeWidth={2.4} />
                          ) : (
                            <Search size={20} strokeWidth={2.4} />
                          )}
                        </span>
                      <span className="btn-find-copy">
                        <strong>
                          {gameLocked
                            ? 'Link Gamertag to Continue'
                            : h2hStateLocked
                              ? 'Paid H2H Locked'
                              : is2v2
                                ? 'Create 2v2 Match'
                                : 'Find Match Now'}
                        </strong>
                        <em>
                          {gameLocked
                            ? `Link your ${requiredGamertag.label} in the Open Challenges gate`
                            : h2hStateLocked
                              ? 'Free ($0) tournaments available in your state'
                              : is2v2
                                ? 'Choose teammate & prize split · 15-min invite'
                                : 'Entry locks after you accept'}
                        </em>
                      </span>
                      {h2hStateLocked || gameLocked ? <Lock size={17} /> : <ArrowRight size={18} />}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="h2h-challenge-panel">
                  <div className="h2h-challenge-grid">
                    <div className={`h2h-open-toggle ${openChallenge ? 'active' : ''}`}>
                      <div className="h2h-open-toggle-head">
                        <div>
                          <span className="mm-label">OPEN CHALLENGE</span>
                          <strong className="h2h-open-title">
                            {openChallenge ? 'Approval required to start' : 'Instant accept challenge'}
                          </strong>
                        </div>
                        <label className="h2h-switch">
                          <input
                            type="checkbox"
                            role="switch"
                            aria-label="Open challenge"
                            aria-checked={openChallenge}
                            checked={openChallenge}
                            onChange={(event) => setOpenChallenge(event.target.checked)}
                          />
                          <span className="h2h-switch-track" aria-hidden="true">
                            <span className="h2h-switch-thumb" />
                          </span>
                        </label>
                      </div>
                      <p className="h2h-open-helper">
                        {openChallenge
                          ? 'Create an open challenge — You must approve the opponent that joins to start it'
                          : 'Standard challenge — the first opponent to accept locks entry fees and starts the match instantly.'}
                      </p>
                      {openChallenge && (
                        <ol className="h2h-open-steps">
                          <li>
                            <span>1</span> Post your challenge — only your entry is reserved
                          </li>
                          <li>
                            <span>2</span> Inspect the joining player&apos;s Scouting Card
                          </li>
                          <li>
                            <span>3</span> Approve to lock entry fees, or decline to keep it open
                          </li>
                        </ol>
                      )}
                    </div>

                    <div className="h2h-challenge-options">
                      <div className="mm-field">
                        <span className="mm-label">OPPONENT SKILL</span>
                        <div
                          className="h2h-choice-pills"
                          role="group"
                          aria-label="Opponent skill restriction"
                        >
                          <button
                            type="button"
                            className={`h2h-choice-pill ${skillRestriction === 'all' ? 'active' : ''}`}
                            aria-pressed={skillRestriction === 'all'}
                            onClick={() => setSkillRestriction('all')}
                          >
                            Open to All Skills
                          </button>
                          <button
                            type="button"
                            className={`h2h-choice-pill ${skillRestriction === 'similar' ? 'active' : ''}`}
                            aria-pressed={skillRestriction === 'similar'}
                            onClick={() => setSkillRestriction('similar')}
                          >
                            Similar Skill ±{SIMILAR_SKILL_RANGE} SR
                          </button>
                        </div>
                      </div>
                      <span className="h2h-account-note h2h-official-tiebreak">
                        <ShieldCheck size={12} />{' '}
                        {isSportsGame(config.game) ? (
                          <>
                            <strong>No ties:</strong> a tied score is recorded and both players redo the
                            match, then submit the final score.
                          </>
                        ) : (
                          <>
                            Official tiebreaker: <strong>{officialTiebreaker(formatConfig)}</strong> — set by
                            the Owner in the game rulebook for this format.
                          </>
                        )}
                      </span>
                      <span className="h2h-account-note">
                        <ShieldCheck size={12} />{' '}
                        {openChallenge
                          ? 'Fees lock only after the creator approves the opponent.'
                          : 'Fees lock instantly when the first opponent accepts.'}
                      </span>
                    </div>
                  </div>

                  <div className="mm-row mm-row-mode h2h-challenge-cta-row">
                    <div className="mm-cta-block">
                      {geoNotes}
                      <button
                        type="button"
                        className={`btn btn-primary btn-find ${h2hStateLocked || gameLocked || entryPaused ? 'is-locked' : ''}`}
                        onClick={handlePostChallenge}
                        disabled={h2hStateLocked || entryPaused}
                        title={
                          entryPaused
                            ? entryPauseNotice ?? 'New paid entries are paused for maintenance.'
                            : gameLocked
                              ? `Link your ${requiredGamertag.label} to unlock ${game.name} matches.`
                              : h2hStateLocked
                                ? h2hAccess.message
                                : undefined
                        }
                      >
                        <span className="btn-find-icon">
                          {h2hStateLocked || gameLocked ? (
                            <Lock size={19} strokeWidth={2.4} />
                          ) : is2v2 ? (
                            <Users size={19} strokeWidth={2.2} />
                          ) : openChallenge ? (
                            <Swords size={19} strokeWidth={2.2} />
                          ) : (
                            <ArrowRight size={19} strokeWidth={2.4} />
                          )}
                        </span>
                        <span className="btn-find-copy">
                          <strong>
                            {gameLocked
                              ? 'Link Gamertag to Post'
                              : h2hStateLocked
                                ? 'Paid H2H Locked'
                                : is2v2
                                  ? openChallenge
                                    ? 'Post 2v2 Open Challenge'
                                    : 'Post 2v2 Challenge'
                                  : openChallenge
                                    ? 'Post Open Challenge'
                                    : 'Post Challenge'}
                          </strong>
                          <em>
                            {gameLocked
                              ? `Link your ${requiredGamertag.label} in the Open Challenges gate`
                              : h2hStateLocked
                                ? 'Free ($0) tournaments available in your state'
                              : is2v2
                                ? `${money(config.entryFee)} Total Prize Pool · set teammate & split next`
                                : openChallenge
                                  ? `${money(config.entryFee)} reserved · you approve the opponent`
                                  : `${money(config.entryFee)} reserved · first to accept locks instantly`}
                          </em>
                        </span>
                        {h2hStateLocked || gameLocked ? <Lock size={17} /> : <ArrowRight size={18} />}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {searching && (
          <div className="mm-search" aria-live="polite">
            <div className="radar" aria-hidden="true">
              <span className="radar-ring r1" />
              <span className="radar-ring r2" />
              <span className="radar-ring r3" />
              <span className="radar-cross h" />
              <span className="radar-cross v" />
              <span className="radar-sweep" />
              <span className="radar-blip b1" />
              <span className="radar-blip b2" />
              <span className="radar-blip b3" />
              <span className="radar-core" />
            </div>

            <div className="mm-search-main">
              <div className="mm-search-title">
                <span>
                  <span className="live-dot" /> SEARCHING FOR OPPONENT
                </span>
                <span className={`sr-window-pill ${widened && mode === 'balanced' ? 'widened' : ''}`}>
                  WINDOW {rangeLabel}
                </span>
              </div>
              <div className="mm-search-timer-row">
                <span className="mm-timer">{timerClock(elapsed * 1000)}</span>
                <span className="mm-timer-label">
                  ELAPSED · {mode === 'balanced' ? (widened ? 'WIDENED SEARCH' : 'PRIMARY WINDOW') : 'FAST TRACK'}
                </span>
                <span className="sr-queue-count">{liveQueue.toLocaleString()} players in queue</span>
              </div>

              {mode === 'balanced' ? (
                <>
                  <div className="window-bar">
                    <div className={`window-seg ${!widened ? 'active' : 'passed'}`}>
                      <span />
                      <em>±150 SR · 0–15s</em>
                    </div>
                    <div className={`window-seg ${widened ? 'active' : ''}`}>
                      <span />
                      <em>±350 SR · 15–30s</em>
                    </div>
                    <i
                      className="window-marker"
                      style={{ left: `${Math.min(100, (elapsed / 30) * 100)}%` }}
                    />
                  </div>
                  <p className="mm-search-note">
                    {widened
                      ? `Search expanded to ±${WIDENED_SKILL_RANGE} SR. Matching with the closest-skill player in queue now.`
                      : `Searching within ±${SIMILAR_SKILL_RANGE} SR of your ${profile.sr} SR. The window widens automatically at 0:15.`}
                  </p>
                </>
              ) : (
                <>
                  <div className="window-bar any">
                    <div className="window-seg active">
                      <span />
                      <em>Open skill range · fastest match</em>
                    </div>
                  </div>
                  <p className="mm-search-note">
                    Any Skill fast track is on. We are matching you across all skill levels in this queue.
                  </p>
                </>
              )}

              <div className="mm-search-chips">
                <span className="mm-config-chip">{game.shortName}</span>
                <span className="mm-config-chip">{config.format}</span>
                <span className="mm-config-chip">{config.platform}</span>
                {effectiveRestricted.length > 0 && (
                  <span className="mm-config-chip restricted" title={restrictedLabel}>
                    Restricted Teams
                  </span>
                )}
                <span className="mm-config-chip stake">${config.entryFee} entry</span>
                <span className="mm-config-chip emerald">Win {money(winAmount)}</span>
              </div>
            </div>

            <div className="mm-search-side">
              <div className="mm-queue-box">
                <span className="mm-label">LIVE QUEUE · MATCHING FILTERS</span>
                <strong>{liveQueue.toLocaleString()}</strong>
                <span>players searching now</span>
              </div>
              <div className="mm-search-actions">
                {mode === 'balanced' && !widened && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={handleExpandNow}>
                    <Radar size={15} />
                    Expand to ±350 SR now
                  </button>
                )}
                <button type="button" className="btn btn-ghost btn-sm danger-ghost" onClick={handleCancel}>
                  Cancel Search
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ScoutingModal
        opponent={foundOpponent}
        config={foundConfig}
        onAccept={handleAccept}
        onDecline={handleDecline}
      />

      <TeamMatchModal
        open={Boolean(teamModal)}
        intent={teamModal?.intent ?? 'matchmaking'}
        config={config}
        approvalRequired={openChallenge}
        skillRestriction={skillRestriction}
        restrictedTeams={effectiveRestricted}
        onClose={() => setTeamModal(null)}
        onCreated={handleTeamCreated}
        onNeedFunds={(needed, totalPot) => {
          setTeamModal(null);
          toast(
            `Creating this 2v2 match needs ${money(needed)} from your wallet today. Add funds to lock your side.`,
            'warn',
          );
          openDeposit(
            `Creating this 2v2 match needs ${money(needed)} from your wallet today (Total Prize Pool ${money(totalPot)}). Add funds to lock your side.`,
          );
        }}
      />
    </>
  );
}

function BadgeRecommended() {
  return <span className="mode-tag recommended">RECOMMENDED</span>;
}
