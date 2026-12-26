import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  ExternalLink,
  FlaskConical,
  Layers,
  Link2,
  Loader2,
  Lock,
  Pause,
  Play,
  Radio,
  RotateCcw,
  ScanLine,
  Send,
  Sparkles,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { activeStaffRole } from '../lib/rbac';
import { isAiWorkerWaking, notifyAiWorkerAwake, useAiWorkerStatus } from '../lib/aiWorker';
import { WatchScoreboard } from '../components/WatchScoreboard';
import { watchApiBase, type WatchMatch, type WatchScoreState, type WatchSlot } from '../lib/watch';
import { aiWorkerAuthHeaders } from '../lib/workerUrl';
import { money } from '../lib/format';
import {
  fetchTwitchVodInfo,
  normalizeTwitchParents,
  parseTwitchSource,
  twitchParentsFor,
  twitchSourceEmbedParam,
  twitchSourceEmbedUrl,
  twitchSourceLabel,
  twitchSourceStartSeconds,
  type TwitchVodInfo,
  type TwitchSource,
} from '../lib/twitch';
import {
  REAL_HUD_GAME,
  REAL_HUD_START_COMMAND,
  SANDBOX_TICK_MS,
  appendAuditDrafts,
  applyRealHudKills,
  applyTransitionToStore,
  buildStreamSandboxPayload,
  calcDraft,
  clampFeePct,
  clampWager,
  createSandboxStore,
  eventsBlocked,
  formulaLine,
  incrementPrimary,
  initialSandboxSelection,
  placementPointsFor,
  preferredWinCondition,
  primaryCount,
  resetRuntimeForRuleset,
  rulesetSummary,
  sandboxFormatCardsFor,
  sandboxFormatFor,
  sandboxGameOptions,
  sandboxGameRule,
  sandboxPayout,
  scoreForSlot,
  setPlacements,
  slotLabel,
  standingsText,
  triggerWin,
  watchMetricFor,
  watchMetricLabelFor,
  winConditionHint,
  normalizeRealHudResult,
  realHudKillsAt,
  realHudNextKill,
  winConditionOptionSuffix,
  winConditionSourceLabel,
  winConditionsForCard,
  type RealHudScanState,
  type SandboxAuditEntry,
  type SandboxContext,
  type SandboxFormat,
  type SandboxGameRule,
  type SandboxLogDraft,
  type SandboxLogKind,
  type SandboxMode,
  type SandboxRuntimeState,
  type SandboxStoreState,
  type SandboxTransition,
} from '../lib/streamSandbox';
import { Panel, StatusPill } from './AdminUi';
import { VisionSandboxInspector, type VisionSandboxHandle } from './VisionSandboxInspector';
import { VISION_START_COMMAND, type VisionTieKind } from '../lib/visionWorker';

interface EndpointResult {
  url: string;
  ok: boolean;
  status: number | null;
  statusText: string;
  ms: number;
  at: number;
  contentType: string;
  body: string;
  error?: string;
}

const LOG_KIND_LABEL: Record<SandboxLogKind, string> = {
  score: 'SCORE',
  calc: 'CALC',
  anticheat: 'ANTI-CHEAT',
  payout: 'PRIZE',
  system: 'SYSTEM',
  endpoint: 'ENDPOINT',
  setup: 'SETUP',
};

/** Where the local reader found the end-screen result (POST /clip-review/sandbox-scan `final.source`). */
const REAL_HUD_SOURCE_LABEL: Record<string, string> = {
  victory_screen: 'VICTORY scorecard',
  scoreboard: 'SCOREBOARD summary',
};

/** Friendly text for a failed sandbox-scan request (local reader offline, busy, bad VOD, ...). */
function realScanErrorText(failure: unknown, status: number | null, detail: unknown): string {
  if (detail && typeof detail === 'object') {
    const record = detail as { message?: unknown; error?: unknown };
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim();
  }
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  if (status === null || failure instanceof TypeError) {
    return `The local AI reader did not answer (it may be offline). Start it with: ${REAL_HUD_START_COMMAND} — then press Read Both VODs again.`;
  }
  if (status >= 500) {
    return `The local AI reader is not running (HTTP ${status}). Start it with: ${REAL_HUD_START_COMMAND} — then press Read Both VODs again.`;
  }
  return `The local AI reader could not read this VOD (HTTP ${status}).`;
}

function formatLogTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function teamSizeLabel(size: number): string {
  const n = Math.min(6, Math.max(1, Math.trunc(size || 1)));
  return n >= 2 ? `${n}v${n} team` : '1v1 solo';
}

function ordinalOptions(game: SandboxGameRule): Array<{ value: string; label: string }> {
  return Array.from({ length: 20 }, (_, index) => {
    const place = index + 1;
    const pts = placementPointsFor(game, place);
    return {
      value: String(place),
      label: `${place}${place === 1 ? 'st' : place === 2 ? 'nd' : place === 3 ? 'rd' : 'th'} Place (+${pts} ${pts === 1 ? 'pt' : 'pts'})`,
    };
  });
}

/**
 * Staff "AI Stream Sandbox" inside /admin (Support / Manager / Owner).
 *
 * Reuses the public /watch WatchScoreboard component and watch-stage styles
 * for a stacked P1 / P2 preview, with a live rules / math / endpoint
 * inspector. Modes:
 *  - embed: Twitch Embed + manual score events
 *  - real:  local BO6 Gun Game VOD reader replay
 *  - vision: real Python AI Vision Worker sessions (live Twitch channels or
 *    recorded VODs, real OCR confidences + bounding boxes + integrity checks)
 * Nothing here creates matches, writes wallets, opens settlements or moves
 * real funds.
 */
export function StreamSandboxPanel() {
  const { viewRole } = useApp();
  const backend = useBackend();
  // Live signed-in staff use their real role; otherwise use the Staff Console role switcher.
  const liveStaffRole = backend.ready && backend.signedIn ? activeStaffRole(backend.profile) : null;
  const effectiveRole = liveStaffRole ?? viewRole;
  if (effectiveRole !== 'owner' && effectiveRole !== 'manager' && effectiveRole !== 'support') return null;
  return <StreamSandboxOwnerTool />;
}

function SandboxStage({
  slot,
  gamertag,
  source,
  embedUrl,
  playNonce,
  phase,
  isWinner,
}: {
  slot: WatchSlot;
  gamertag: string;
  source: TwitchSource | null;
  embedUrl: string | null;
  playNonce: number;
  phase: SandboxRuntimeState['phase'];
  isWinner: boolean;
}) {
  const number = slot === 'player1' ? 1 : 2;
  const label = gamertag.trim() || `Player ${number}`;
  const showIframe = phase === 'running' && embedUrl !== null;
  const paused = phase === 'paused';
  const mountKey = `${slot}|${embedUrl ?? 'none'}|${playNonce}|${showIframe ? 'on' : 'off'}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loaded = loadedKey === mountKey;

  return (
    <div className={`watch-stage sbs-stage ${isWinner ? 'is-winner' : ''} ${showIframe && loaded ? 'is-loaded' : ''}`}>
      {showIframe && embedUrl && (
        <iframe
          key={mountKey}
          className="watch-frame"
          src={embedUrl}
          title={`Player ${number} Twitch stream — ${label}`}
          allow="autoplay; fullscreen; picture-in-picture; encrypted-media"
          onLoad={() => setLoadedKey(mountKey)}
        />
      )}
      {showIframe && (
        <div className="watch-stage-loading" aria-hidden="true">
          <span className="watch-stage-spinner" />
          Loading Player {number} Twitch player…
        </div>
      )}

      <span className="watch-stage-chip">
        <span className={`watch-stage-p ${slot === 'player1' ? 'p1' : 'p2'}`}>P{number}</span>
        <span className="watch-stage-name">{label}</span>
        {source ? (
          source.kind === 'live' ? (
            <span className="watch-stage-live">
              <i aria-hidden="true" /> LIVE
            </span>
          ) : (
            <span className="sbs-stage-vod">{source.kind === 'clip' ? 'CLIP' : 'VOD'}</span>
          )
        ) : (
          <span className="sbs-stage-none">NO SOURCE</span>
        )}
      </span>

      {source && (
        <a
          className="watch-stage-ext"
          href={source.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open Player ${number} Twitch source in a new tab`}
          title="Open original Twitch source"
        >
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      )}

      {!showIframe && paused && (
        <div className="sbs-stage-lock is-paused" role="status">
          <span className="sbs-stage-lock-icon">
            <Pause size={20} aria-hidden="true" />
          </span>
          <strong>Paused</strong>
          <span>Video playback and the AI clock are held. Press Resume to continue.</span>
        </div>
      )}

      {!showIframe && phase === 'idle' && (
        <div className="watch-stage-idle sbs-stage-idle">
          <span className="sbs-idle-orb" aria-hidden="true">
            <Clapperboard size={20} />
          </span>
          <strong>{source ? `Player ${number} ready — ${label}` : `Player ${number} stream is idle`}</strong>
          <span>
            {source
              ? 'Press Sync & Start Both Videos to load this Twitch source.'
              : 'Paste a Twitch live link, VOD / Highlight link or raw channel name.'}
          </span>
        </div>
      )}
    </div>
  );
}

function TelemetryStrip({
  number,
  source,
  sourceLabel,
  elapsedSeconds,
}: {
  number: 1 | 2;
  source: TwitchSource | null;
  sourceLabel: string;
  elapsedSeconds: number;
}) {
  return (
    <div className="sbs-telemetry" aria-label={`Player ${number} stream and VOD telemetry`}>
      <div className="sbs-telemetry-top">
        <span className="sbs-telemetry-label">
          <Radio size={12} aria-hidden="true" /> STREAM / VOD TELEMETRY
        </span>
        <span className={`sbs-source-pill ${source?.kind ?? 'none'}`}>{sourceLabel}</span>
        <span
          className="sbs-telemetry-ts"
          title="Synced sandbox clock in seconds, plus any start offset parsed from a Twitch VOD link (?t=10m0s). Twitch embeds are cross-origin and cannot report their own playback time."
        >
          Current Video Timestamp: <strong>{elapsedSeconds}s</strong>
          <em>({formatClock(elapsedSeconds)})</em>
        </span>
      </div>
    </div>
  );
}

function StreamSandboxOwnerTool() {
  const { db, toast } = useApp();
  const aiWorker = useAiWorkerStatus();
  const aiWaking = isAiWorkerWaking(aiWorker);
  const currentHostname =
    typeof window !== 'undefined' && window.location.hostname ? window.location.hostname.toLowerCase() : 'localhost';

  /* ------------------------------- Setup form ------------------------------ */
  // Game title, format card, rule pills and win conditions are read live from the H2H Format Builder.
  const [initialSelection] = useState(() => initialSandboxSelection(db.games, db.h2hFormats));
  const [gameId, setGameId] = useState(initialSelection.gameId);
  const [formatCardId, setFormatCardId] = useState(initialSelection.formatCardId);
  const [winConditionId, setWinConditionId] = useState(initialSelection.winConditionId);
  const [wagerInput, setWagerInput] = useState('50');
  const [feeInput, setFeeInput] = useState('10');
  const [mode, setMode] = useState<SandboxMode>('embed');
  const inspectorRef = useRef<VisionSandboxHandle | null>(null);
  const [link1, setLink1] = useState('');
  const [link2, setLink2] = useState('');
  const [tag1, setTag1] = useState('');
  const [tag2, setTag2] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [parentOverride, setParentOverride] = useState('');
  const [endpointUrl, setEndpointUrl] = useState('');

  /* ------------------------------ Real HUD read ---------------------------- */
  // One sandbox-scan result per Twitch VOD id (cached until the VOD is re-read or the page reloads).
  const [realScans, setRealScans] = useState<Record<string, RealHudScanState>>({});
  const [realScanning, setRealScanning] = useState(false);
  const [, setRealScanTick] = useState(0);
  const realScanBusyRef = useRef(false);

  const [startAttempted, setStartAttempted] = useState(false);
  const [formError, setFormError] = useState('');
  const [placement1, setPlacement1] = useState('2');
  const [placement2, setPlacement2] = useState('5');
  const [placementError, setPlacementError] = useState('');

  /* ------------------------------ Playback shell --------------------------- */
  const [syncKey, setSyncKey] = useState(0);
  const [embedTimeSeconds, setEmbedTimeSeconds] = useState(0);

  const builderGames = useMemo(() => sandboxGameOptions(db.games), [db.games]);
  const gameSource = builderGames.find((item) => item.id === gameId) ?? builderGames[0];
  const formatCards = useMemo(
    () => sandboxFormatCardsFor(db.h2hFormats, gameSource.id),
    [db.h2hFormats, gameSource.id],
  );
  const formatCard = formatCards.find((card) => card.id === formatCardId) ?? formatCards[0];
  const game = sandboxGameRule(gameSource, formatCard);
  const winOptions = winConditionsForCard(game, formatCard);
  const winCondition = preferredWinCondition(winOptions, winConditionId);
  const format: SandboxFormat = sandboxFormatFor(formatCard, winCondition);
  const placementMode = format === 'br-points';
  const visionTieKind: VisionTieKind = /madden|nfl|fifa|fc\s?2|nba|sports/i.test(`${game.id} ${game.name}`)
    ? 'sports'
    : game.supportsBattleRoyale
      ? 'battle_damage'
      : 'none';
  const wagerNumber = Number.parseFloat(wagerInput);
  const feeNumber = Number.parseFloat(feeInput);
  const wager = Number.isFinite(wagerNumber) ? wagerNumber : 0;
  const feePct = Number.isFinite(feeNumber) ? feeNumber : 0;
  const ctx: SandboxContext = { game, format, formatCard, winCondition, wager, feePct };
  const payout = sandboxPayout(wager, feePct, formatCard.teamSize);

  const source1 = useMemo(() => parseTwitchSource(link1), [link1]);
  const source2 = useMemo(() => parseTwitchSource(link2), [link2]);
  const sourceLabel1 = source1 ? twitchSourceLabel(source1) : 'NO SOURCE';
  const sourceLabel2 = source2 ? twitchSourceLabel(source2) : 'NO SOURCE';

  /* --------------------------- VOD length lookup --------------------------- */
  const [vodInfo1, setVodInfo1] = useState<TwitchVodInfo | null>(null);
  const [vodInfo2, setVodInfo2] = useState<TwitchVodInfo | null>(null);
  const vodId1 = source1?.kind === 'vod' ? source1.videoId : null;
  const vodId2 = source2?.kind === 'vod' ? source2.videoId : null;
  const vodLength1 = source1?.kind === 'vod' && vodInfo1?.id === source1.videoId ? vodInfo1.lengthSeconds : null;
  const vodLength2 = source2?.kind === 'vod' && vodInfo2?.id === source2.videoId ? vodInfo2.lengthSeconds : null;
  // With two recorded VODs, the match timeline ends at the shorter video (after any ?t= offset).
  const vodRemaining1 =
    source1?.kind === 'vod' && vodLength1 !== null ? Math.max(0, vodLength1 - twitchSourceStartSeconds(source1)) : null;
  const vodRemaining2 =
    source2?.kind === 'vod' && vodLength2 !== null ? Math.max(0, vodLength2 - twitchSourceStartSeconds(source2)) : null;
  const vodEndSeconds = vodRemaining1 !== null && vodRemaining2 !== null ? Math.min(vodRemaining1, vodRemaining2) : null;

  // Real HUD read results for the two linked VODs (keyed by video id, so tags or links can change safely).
  const realScan1 = vodId1 ? realScans[vodId1] : undefined;
  const realScan2 = vodId2 ? realScans[vodId2] : undefined;
  const realResult1 = realScan1?.status === 'done' ? realScan1.result : null;
  const realResult2 = realScan2?.status === 'done' ? realScan2.result : null;
  const realReadsReady = Boolean(realResult1 && realResult2);

  const effectiveParents = twitchParentsFor(parentOverride);
  const overrideRaw = parentOverride.trim();
  const overrideInvalid = overrideRaw.length > 0 && normalizeTwitchParents(overrideRaw).length === 0;
  const parentOption = overrideRaw ? parentOverride : null;
  const embedUrlFor = (
    source: TwitchSource | null,
    options: { autoplay: boolean; muted?: boolean; baseSeconds?: number },
  ): string | null => {
    if (!source) return null;
    const timeSeconds = (options.baseSeconds ?? 0) + twitchSourceStartSeconds(source);
    return twitchSourceEmbedUrl(source, {
      autoplay: options.autoplay,
      muted: options.muted,
      parent: parentOption,
      timeSeconds: timeSeconds > 0 ? timeSeconds : undefined,
    });
  };
  const formEmbedUrl1 = embedUrlFor(source1, { autoplay: false }) ?? '';
  const formEmbedUrl2 = embedUrlFor(source2, { autoplay: false }) ?? '';

  /* ------------------------------- Store + refs ---------------------------- */
  const [store, setStore] = useState<SandboxStoreState>(() => createSandboxStore());
  const { runtime, logs } = store;
  const storeRef = useRef(store);
  storeRef.current = store;
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const vodEndRef = useRef<number | null>(null);
  vodEndRef.current = vodEndSeconds;
  const realLaneRef = useRef<{
    player1: { result: NonNullable<typeof realResult1>; offsetSeconds: number } | null;
    player2: { result: NonNullable<typeof realResult2>; offsetSeconds: number } | null;
  }>({ player1: null, player2: null });
  realLaneRef.current = {
    player1:
      realResult1 && source1?.kind === 'vod'
        ? { result: realResult1, offsetSeconds: twitchSourceStartSeconds(source1) }
        : null,
    player2:
      realResult2 && source2?.kind === 'vod'
        ? { result: realResult2, offsetSeconds: twitchSourceStartSeconds(source2) }
        : null,
  };
  const vodEnded = vodEndSeconds !== null && runtime.elapsedSeconds >= vodEndSeconds;
  const vodEndLoggedRef = useRef<number | null>(null);
  const vodEndClock = vodEndSeconds !== null ? formatClock(vodEndSeconds) : '';

  const appendLog = useCallback((draft: SandboxLogDraft | SandboxLogDraft[], at = Date.now()) => {
    const drafts = Array.isArray(draft) ? draft : [draft];
    setStore((prev) => appendAuditDrafts(prev, drafts, at));
  }, []);

  const handleVisionAudit = useCallback(
    (kind: SandboxLogKind, title: string, detail: string) => {
      appendLog({ kind, title, detail });
    },
    [appendLog],
  );

  const runTransition = useCallback(
    (make: (state: SandboxRuntimeState, activeCtx: SandboxContext) => SandboxTransition) => {
      const activeCtx = ctxRef.current;
      const at = Date.now();
      setStore((prev) => applyTransitionToStore(prev, make(prev.runtime, activeCtx), at));
    },
    [],
  );

  /* ------------------------------- Timers ---------------------------------- */
  // Recorded VOD metadata (length). A failed lookup returns null and leaves the timeline uncapped.
  useEffect(() => {
    if (!vodId1) {
      setVodInfo1(null);
      return undefined;
    }
    let alive = true;
    fetchTwitchVodInfo(vodId1).then((info) => {
      if (alive) setVodInfo1(info);
    });
    return () => {
      alive = false;
    };
  }, [vodId1]);

  useEffect(() => {
    if (!vodId2) {
      setVodInfo2(null);
      return undefined;
    }
    let alive = true;
    fetchTwitchVodInfo(vodId2).then((info) => {
      if (alive) setVodInfo2(info);
    });
    return () => {
      alive = false;
    };
  }, [vodId2]);

  // Refresh the elapsed seconds shown on a VOD card while the local reader is scanning.
  useEffect(() => {
    if (!realScanning) return undefined;
    const id = window.setInterval(() => setRealScanTick((value) => value + 1), 1000);
    return () => window.clearInterval(id);
  }, [realScanning]);

  // 1-second synced playback clock (seconds shown under each Twitch video). It freezes at
  // the shorter recorded VOD's end when both sources are VODs with a known length.
  // Real HUD Read mode: on every tick, apply the real kills that the VOD HUD shows at the new clock time.
  useEffect(() => {
    if (runtime.phase !== 'running' || vodEnded || modeRef.current === 'vision') return undefined;
    const id = window.setInterval(() => {
      const at = Date.now();
      setStore((prev) => {
        if (prev.runtime.phase !== 'running') return prev;
        const elapsed = prev.runtime.elapsedSeconds;
        if (vodEndSeconds !== null && elapsed >= vodEndSeconds) return prev;
        const nextElapsed = vodEndSeconds !== null ? Math.min(vodEndSeconds, elapsed + 1) : elapsed + 1;
        let next: SandboxStoreState = { ...prev, runtime: { ...prev.runtime, elapsedSeconds: nextElapsed } };
        if (modeRef.current === 'real') {
          const activeCtx = ctxRef.current;
          const lanes = realLaneRef.current;
          (['player1', 'player2'] as const).forEach((slot) => {
            const lane = lanes[slot];
            if (!lane) return;
            const target = realHudKillsAt(lane.result, nextElapsed + lane.offsetSeconds);
            if (primaryCount(next.runtime.players[slot], activeCtx.game) < target) {
              next = applyTransitionToStore(next, applyRealHudKills(next.runtime, activeCtx, slot, target), at);
            }
          });
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [runtime.phase, vodEnded, vodEndSeconds]);

  // 3-second calculation tick: logs the current formula math. It never adds score events.
  // Stops at the recorded VOD end.
  const logicTickRef = useRef<() => void>(() => {});
  logicTickRef.current = () => {
    if (modeRef.current === 'vision') return;
    const activeCtx = ctxRef.current;
    const at = Date.now();
    setStore((prev) => {
      if (prev.runtime.phase !== 'running' || eventsBlocked(prev.runtime)) return prev;
      if (vodEndRef.current !== null && prev.runtime.elapsedSeconds >= vodEndRef.current) return prev;
      return appendAuditDrafts(prev, [calcDraft(prev.runtime, activeCtx)], at);
    });
  };

  useEffect(() => {
    if (runtime.phase !== 'running' || vodEnded || mode === 'vision') return undefined;
    const id = window.setInterval(() => logicTickRef.current(), SANDBOX_TICK_MS);
    return () => window.clearInterval(id);
  }, [runtime.phase, vodEnded, mode]);

  // Recorded timeline finished: clamp the clock to the VOD end, stop the AI scan (effects above)
  // and write one audit line for this run.
  useEffect(() => {
    if (vodEndSeconds === null || runtime.phase === 'idle') return;
    if (runtime.elapsedSeconds < vodEndSeconds) return;
    if (vodEndLoggedRef.current === vodEndSeconds) return;
    vodEndLoggedRef.current = vodEndSeconds;
    const at = Date.now();
    const clockLabel = modeRef.current === 'real' ? 'real HUD replay' : 'clock';
    const detail = runtime.winnerSlot
      ? `The shorter VOD ended at ${formatClock(vodEndSeconds)} (${vodEndSeconds}s). The match is already final.`
      : `${clockLabel} stops at the shorter VOD (${formatClock(vodEndSeconds)} · ${vodEndSeconds}s). Press Trigger Win to settle the current leader${
          placementMode ? ', or Set Placement for Battle Royale placement points' : ''
        }. Manual +1 buttons and Reset & Clear stay available.`;
    setStore((prev) =>
      appendAuditDrafts(
        { ...prev, runtime: { ...prev.runtime, elapsedSeconds: vodEndSeconds } },
        [{ kind: 'system', title: `VOD ended · clock frozen at T+${vodEndSeconds}s`, detail }],
        at,
      ),
    );
  }, [runtime.elapsedSeconds, runtime.phase, vodEndSeconds, placementMode]);

  /* ------------------------------ Endpoint tester -------------------------- */
  const [endpointInputError, setEndpointInputError] = useState('');
  const [endpointSending, setEndpointSending] = useState(false);
  const [endpointResult, setEndpointResult] = useState<EndpointResult | null>(null);
  const endpointAbortRef = useRef<AbortController | null>(null);
  const endpointSeq = useRef(0);

  useEffect(
    () => () => {
      endpointSeq.current += 1;
      endpointAbortRef.current?.abort();
    },
    [],
  );

  /* ------------------------------ Derived state ---------------------------- */
  const score1 = scoreForSlot(runtime, ctx, 'player1');
  const score2 = scoreForSlot(runtime, ctx, 'player2');
  const formula1 = formulaLine('Player 1', ctx, runtime.players.player1);
  const formula2 = formulaLine('Player 2', ctx, runtime.players.player2);
  const triggersDisabled = eventsBlocked(runtime);
  const finalWinner = runtime.winnerSlot;
  const stakesLocked =
    runtime.phase !== 'idle' || finalWinner !== null || runtime.suddenDeath || score1 > 0 || score2 > 0;
  const timestamp1 = runtime.elapsedSeconds + twitchSourceStartSeconds(source1);
  const timestamp2 = runtime.elapsedSeconds + twitchSourceStartSeconds(source2);
  const statusPill: { tone: 'cyan' | 'emerald' | 'amber' | 'crimson'; label: string } = finalWinner
    ? { tone: 'emerald', label: 'FINAL · WINNER DECLARED' }
    : vodEnded
      ? {
          tone: 'amber',
          label: mode === 'real' ? 'VOD ENDED · REAL HUD FINAL' : 'VOD ENDED · CLOCK FROZEN',
        }
      : runtime.suddenDeath
        ? { tone: 'amber', label: 'LIVE · SUDDEN DEATH' }
        : runtime.phase === 'running'
          ? {
              tone: 'cyan',
              label: mode === 'real' ? 'RUNNING · REAL HUD REPLAY' : 'RUNNING · EMBED · 3s CALC',
            }
          : runtime.phase === 'paused'
            ? { tone: 'amber', label: 'PAUSED' }
            : { tone: 'cyan', label: 'IDLE · READY' };

  const watchMatch: WatchMatch = {
    id: 'sandbox-ai-stream',
    gameId: game.id,
    gameName: game.name,
    gameIcon: game.icon,
    accent: game.accent,
    platform: 'Crossplay',
    formatLabel: formatCard.name,
    wagerRule: winCondition.label,
    metric: watchMetricFor(game, format),
    metricLabel: watchMetricLabelFor(game, format),
    aiMetric: game.metric,
    target: winCondition.target,
    // WatchScoreboard takes the per-side entry fee and shows 2 × entry fee as the prize pool.
    wager: payout.sideStake,
    status: finalWinner ? 'completed' : 'live',
    player1: {
      username: tag1.trim() || 'Player 1',
      accent: '#ff4655',
      twitchHandle: source1?.kind === 'live' ? source1.channel : 'player1',
    },
    player2: {
      username: tag2.trim() || 'Player 2',
      accent: '#a78bfa',
      twitchHandle: source2?.kind === 'live' ? source2.channel : 'player2',
    },
  };
  const watchState: WatchScoreState = {
    score1,
    score2,
    status: finalWinner ? 'final' : 'live',
    winnerSlot: finalWinner,
    leaderSlot: score1 === score2 ? null : score1 > score2 ? 'player1' : 'player2',
    source: 'sandbox',
    updatedAt: Date.now(),
  };

  const runningEmbedUrl = (source: TwitchSource | null): string | null =>
    embedUrlFor(source, { autoplay: true, muted: true, baseSeconds: embedTimeSeconds });
  const embedUrl1 = runningEmbedUrl(source1);
  const embedUrl2 = runningEmbedUrl(source2);

  const probeEmbedUrl = (source: TwitchSource | null, seconds: number): string | null =>
    embedUrlFor(source, { autoplay: true, muted: true, baseSeconds: seconds });
  const requestPayloadText = JSON.stringify(
    buildStreamSandboxPayload({
      ctx,
      runtime,
      gamertag1: tag1,
      gamertag2: tag2,
      source1,
      source2,
      embedUrl1: probeEmbedUrl(source1, runtime.elapsedSeconds),
      embedUrl2: probeEmbedUrl(source2, runtime.elapsedSeconds),
      sentAt: new Date().toISOString(),
      mode,
      realHud: { player1: realResult1, player2: realResult2 },
    }),
    null,
    2,
  );

  const placementOptions = ordinalOptions(game);
  const blockReason = finalWinner ? 'Match is final — press Reset & Clear to start a new test.' : '';

  /* ------------------------------- Handlers -------------------------------- */
  const resetForRuleset = useCallback(
    (detail: string) => {
      const at = Date.now();
      vodEndLoggedRef.current = null;
      setEmbedTimeSeconds(0);
      setSyncKey((value) => value + 1);
      setStartAttempted(false);
      setFormError('');
      setPlacementError('');
      setPlacement1('2');
      setPlacement2('5');
      setStore((prev) =>
        appendAuditDrafts(
          { ...prev, runtime: resetRuntimeForRuleset(prev.runtime) },
          [{ kind: 'setup', title: 'Ruleset changed · match reset', detail }],
          at,
        ),
      );
    },
    [],
  );

  const handleGameChange = (nextId: string) => {
    const nextSource = builderGames.find((item) => item.id === nextId);
    if (!nextSource) return;
    const nextCard = sandboxFormatCardsFor(db.h2hFormats, nextId)[0];
    const nextGame = sandboxGameRule(nextSource, nextCard);
    const nextWin = winConditionsForCard(nextGame, nextCard)[0];
    setGameId(nextId);
    setFormatCardId(nextCard.id);
    setWinConditionId(nextWin.id);
    resetForRuleset(
      `Game → ${nextGame.name} · ${nextCard.name} · ${nextWin.label} (from H2H Format Builder). Scores, placements, clock and winner were cleared.`,
    );
  };

  const handleFormatChange = (nextCardId: string) => {
    const nextCard = formatCards.find((card) => card.id === nextCardId);
    if (!nextCard) return;
    const nextGame = sandboxGameRule(gameSource, nextCard);
    const nextWin = preferredWinCondition(winConditionsForCard(nextGame, nextCard), winConditionId);
    setFormatCardId(nextCard.id);
    setWinConditionId(nextWin.id);
    resetForRuleset(
      `Format card → ${nextCard.name} · ${nextWin.label} (from H2H Format Builder). Scores, placements, clock and winner were cleared.`,
    );
  };

  const handleWinConditionChange = (nextId: string) => {
    const nextWin = winOptions.find((option) => option.id === nextId);
    if (!nextWin) return;
    setWinConditionId(nextWin.id);
    resetForRuleset(
      `Win condition → ${nextWin.label} (${winConditionSourceLabel(nextWin.source)}). Scores, placements, clock and winner were cleared.`,
    );
  };

  const handleModeChange = (nextMode: SandboxMode) => {
    if (nextMode === mode || runtime.phase !== 'idle') return;
    setMode(nextMode);
    setFormError('');
    appendLog({
      kind: 'system',
      title: `Testing mode → ${
        nextMode === 'real'
          ? 'Real HUD Read (BO6 Gun Game · local AI reader)'
          : nextMode === 'vision'
            ? 'Real AI Vision Worker (live Twitch channel or recorded VOD)'
            : 'Twitch Embed + Manual Score Events'
      }`,
      detail:
        nextMode === 'real'
          ? `The free local AI reader reads each VOD's Black Ops 6 Gun Game HUD once (no API key), then the real POV kills are applied on the sandbox clock. Press “Read Both VODs” before Sync & Start.`
          : nextMode === 'vision'
            ? `Opens two ephemeral sandbox sessions on the Python AI Vision Worker (${VISION_START_COMMAND}). Real OCR confidence scores, bounding boxes, live integrity checks, H2H + Tournament rule and tie-breaker simulations. Zero wallet, escrow or settlement writes.`
            : 'No automatic scoring events. The 3-second tick logs the formula; trigger score events with the manual +1 buttons.',
    });
  };

  const handleReadVods = async () => {
    if (realScanBusyRef.current) return;
    if (storeRef.current.runtime.phase !== 'idle') {
      setFormError('Real HUD Read scans VODs only while the sandbox is idle. Press Reset & Clear before re-reading.');
      return;
    }
    setFormError('');
    const targets: { label: string; videoId: string; url: string }[] = [];
    if (source1?.kind === 'vod') {
      targets.push({ label: 'P1', videoId: source1.videoId, url: `https://www.twitch.tv/videos/${source1.videoId}` });
    }
    if (source2?.kind === 'vod') {
      targets.push({ label: 'P2', videoId: source2.videoId, url: `https://www.twitch.tv/videos/${source2.videoId}` });
    }
    if (targets.length === 0) {
      setFormError(
        'Real HUD Read needs Twitch VOD links for both players (twitch.tv/videos/...). Live channels and clips are not supported by the local reader.',
      );
      return;
    }
    if (targets.length < 2) {
      setFormError('Real HUD Read needs a Twitch VOD link for both Player 1 and Player 2 before both VODs can be read.');
    }
    realScanBusyRef.current = true;
    setRealScanning(true);
    try {
      for (const target of targets) {
        const startedAt = Date.now();
        setRealScans((prev) => ({
          ...prev,
          [target.videoId]: { status: 'scanning', result: null, error: '', startedAt, finishedAt: null },
        }));
        appendLog({
          kind: 'system',
          title: `Real HUD read started · ${target.label} VOD ${target.videoId}`,
          detail:
            'The local AI reader downloads the VOD and reads the BO6 Gun Game HUD once (on demand). This takes about 30–90 s for a 5-minute VOD and longer for long VODs (up to 20 minutes); nothing is scored until you press Sync & Start.',
        });
        let status: number | null = null;
        let detail: unknown = null;
        let data: unknown = null;
        let failure: unknown = null;
        try {
          const authHeaders = await aiWorkerAuthHeaders();
          const res = await fetch(`${watchApiBase()}/clip-review/sandbox-scan`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...authHeaders },
            body: JSON.stringify({ url: target.url }),
            cache: 'no-store',
          });
          status = res.status;
          const text = await res.text();
          try {
            const parsed = text ? JSON.parse(text) : null;
            if (res.ok) data = parsed;
            else detail = (parsed as { detail?: unknown } | null)?.detail ?? null;
          } catch {
            detail = null;
          }
        } catch (caught) {
          failure = caught;
        }
        const finishedAt = Date.now();
        const tookSeconds = Math.round((finishedAt - startedAt) / 1000);
        if (status !== null && status >= 200 && status < 300 && data) {
          const result = normalizeRealHudResult(target.videoId, data);
          setRealScans((prev) => ({
            ...prev,
            [target.videoId]: { status: 'done', result, error: '', startedAt, finishedAt },
          }));
          const finalText =
            result.finalKills !== null
              ? result.final
                ? `final ${result.finalKills} kills read from the ${REAL_HUD_SOURCE_LABEL[result.final.source] ?? 'end screen'} at ${formatClock(result.final.at)}`
                : `final ${result.finalKills} kills from the live HUD (end-screen result not confirmed)`
              : 'no end-screen result';
          appendLog({
            kind: 'system',
            title: `Real HUD read done · ${target.label} VOD ${target.videoId} · ${result.finalKills ?? result.liveKills} kills`,
            detail: `${result.events.length} real kill steps read from the POV HUD row · ${finalText} · VOD length ${
              result.durationSeconds !== null ? formatClock(result.durationSeconds) : 'unknown'
            } · local reader took ${result.elapsedSeconds !== null ? `${Math.round(result.elapsedSeconds)}s` : `${tookSeconds}s`}.${
              result.warnings.length > 0 ? ` ${result.warnings.join(' ')}` : ''
            }`,
          });
        } else {
          const message = realScanErrorText(failure, status, detail);
          setRealScans((prev) => ({
            ...prev,
            [target.videoId]: { status: 'error', result: null, error: message, startedAt, finishedAt },
          }));
          appendLog({
            kind: 'system',
            title: `Real HUD read failed · ${target.label} VOD ${target.videoId}`,
            detail: message,
          });
        }
      }
    } finally {
      realScanBusyRef.current = false;
      setRealScanning(false);
    }
  };

  const handleStart = () => {
    if (runtime.phase !== 'idle' || runtime.winnerSlot !== null) return;
    setStartAttempted(true);
    setFormError('');
    const problems: string[] = [];
    if (!source1) problems.push('Player 1 needs a valid Twitch live channel, VOD or Highlight link.');
    if (!source2) problems.push('Player 2 needs a valid Twitch live channel, VOD or Highlight link.');
    if (!tag1.trim()) problems.push('Player 1 in-game gamertag is required.');
    if (!tag2.trim()) problems.push('Player 2 in-game gamertag is required.');
    if (mode === 'real') {
      if (!vodId1 || !vodId2) {
        problems.push('Real HUD Read needs Twitch VOD links for both players (twitch.tv/videos/...).');
      } else if (!realReadsReady || realScanning) {
        problems.push(
          'Press “Read Both VODs” first: the local AI reader must read both VOD HUDs before a real replay can start.',
        );
      }
    }
    if (mode === 'vision') {
      if (source1?.kind === 'clip') {
        problems.push('Player 1: Twitch clips are not supported by the AI Vision Worker — use a live channel or a recorded VOD link.');
      }
      if (source2?.kind === 'clip') {
        problems.push('Player 2: Twitch clips are not supported by the AI Vision Worker — use a live channel or a recorded VOD link.');
      }
    }
    if (problems.length > 0) {
      setFormError(problems.join(' '));
      return;
    }
    // Auto-wake the RunPod AI worker when the sandbox test starts (best effort).
    void notifyAiWorkerAwake('sandbox');
    const at = Date.now();
    vodEndLoggedRef.current = null;
    setEmbedTimeSeconds(0);
    setSyncKey((value) => value + 1);
    setStore((prev) => {
      const nextRuntime: SandboxRuntimeState = { ...prev.runtime, phase: 'running', elapsedSeconds: 0 };
      return appendAuditDrafts(
        { ...prev, runtime: nextRuntime },
        [
          {
            kind: 'system',
            title: 'Sync & Start · both videos started together',
            detail: `Synced at T+0s · Mode: ${
              mode === 'real'
                ? `Real HUD Read (${REAL_HUD_GAME} · real POV kills from the local AI reader, replayed on the clock)`
                : mode === 'vision'
                  ? 'Real AI Vision Worker (live Twitch channel or recorded VOD · ephemeral sandbox sessions, zero wallet/escrow impact)'
                  : 'Twitch Embed + Manual Score Events'
            } · ${game.name} · ${formatCard.name} · ${winCondition.label}${
              vodEndSeconds !== null ? ` · VOD timeline ${vodEndClock} (shorter video)` : ''
            }${mode === 'vision' ? '' : ` · parent=${effectiveParents.join(', ')}`}.`,
          },
        ],
        at,
      );
    });
    if (mode === 'vision') inspectorRef.current?.start();
  };

  const handlePauseResume = () => {
    if (runtime.phase === 'running') {
      if (modeRef.current === 'vision') inspectorRef.current?.stop();
      const at = Date.now();
      setStore((prev) => {
        if (prev.runtime.phase !== 'running') return prev;
        const nextRuntime: SandboxRuntimeState = { ...prev.runtime, phase: 'paused' };
        return appendAuditDrafts(
          { ...prev, runtime: nextRuntime },
          [
            {
              kind: 'system',
              title: 'Paused · playback + AI tick held',
              detail: `Clock held at T+${nextRuntime.elapsedSeconds}s. Manual event buttons stay available.`,
            },
          ],
          at,
        );
      });
      return;
    }
    if (runtime.phase !== 'paused') return;
    if (modeRef.current === 'vision') inspectorRef.current?.start();
    const at = Date.now();
    setEmbedTimeSeconds(runtime.elapsedSeconds);
    setSyncKey((value) => value + 1);
    setStore((prev) => {
      if (prev.runtime.phase !== 'paused') return prev;
      const nextRuntime: SandboxRuntimeState = { ...prev.runtime, phase: 'running' };
      return appendAuditDrafts(
        { ...prev, runtime: nextRuntime },
        [
          {
            kind: 'system',
            title: vodEnded ? 'Resumed · VOD ended, clock stays frozen' : 'Resumed · playback + AI tick continue',
            detail: vodEnded
              ? `Resuming from T+${nextRuntime.elapsedSeconds}s. The shorter VOD already ended, so the clock stays frozen.`
              : `Resuming from T+${nextRuntime.elapsedSeconds}s. ${
                  mode === 'real'
                    ? 'Real HUD Read keeps applying the real kills shown in each VOD at the sandbox clock time.'
                    : mode === 'vision'
                      ? 'Real AI Vision Worker reopens both ephemeral sandbox sessions (no settlement, wallet or escrow write).'
                      : 'Embed mode logs a calculation tick every 3s until you trigger an event.'
                }`,
          },
        ],
        at,
      );
    });
  };

  const handleReset = () => {
    endpointSeq.current += 1;
    endpointAbortRef.current?.abort();
    endpointAbortRef.current = null;
    setEndpointSending(false);
    setEndpointResult(null);
    setEndpointInputError('');
    setStartAttempted(false);
    setFormError('');
    setPlacementError('');
    setPlacement1('2');
    setPlacement2('5');
    vodEndLoggedRef.current = null;
    setEmbedTimeSeconds(0);
    setSyncKey((value) => value + 1);
    if (modeRef.current === 'vision') inspectorRef.current?.reset();
    setStore(createSandboxStore());
  };

  const handleIncrement = (slot: WatchSlot) => {
    runTransition((state, activeCtx) => incrementPrimary(state, slot, activeCtx, 'manual'));
  };

  const handleSetPlacement = () => {
    if (format !== 'br-points') return;
    const p1 = Number.parseInt(placement1, 10);
    const p2 = Number.parseInt(placement2, 10);
    if (!Number.isFinite(p1) || !Number.isFinite(p2)) {
      setPlacementError('Pick a placement for both players.');
      return;
    }
    if (p1 === p2) {
      setPlacementError('Choose different placements for Player 1 and Player 2.');
      return;
    }
    setPlacementError('');
    runTransition((state, activeCtx) => setPlacements(state, p1, p2, activeCtx, 'manual'));
  };

  const handleTriggerWin = () => {
    runTransition((state, activeCtx) => triggerWin(state, activeCtx));
  };

  const handlePreviewChallenge = () => {
    toast('Sandbox preview only — no match was created and no funds moved.', 'info');
    appendLog({
      kind: 'system',
      title: 'Preview winner CTA clicked · no match created',
      detail: 'The /watch scoreboard CTA is display-only inside the AI Stream Sandbox. It never touches matches or wallets.',
    });
  };

  const handleSendEndpoint = async () => {
    setEndpointInputError('');
    const raw = endpointUrl.trim();
    if (!raw) {
      setEndpointInputError('Enter an API or webhook URL first.');
      return;
    }
    let target: string;
    try {
      if (raw.startsWith('/') && !raw.startsWith('//')) {
        target = new URL(raw, window.location.origin).toString();
      } else {
        const parsed = new URL(raw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('unsupported protocol');
        }
        target = parsed.toString();
      }
    } catch {
      setEndpointInputError('Enter a valid http:// or https:// URL, or a same-origin path such as /clip-review.');
      return;
    }
    if (endpointSending) return;

    const seq = ++endpointSeq.current;
    const controller = new AbortController();
    endpointAbortRef.current = controller;
    setEndpointSending(true);
    setEndpointResult(null);

    const at = Date.now();
    const startedAt = performance.now();
    const activeCtx = ctxRef.current;
    const latestRuntime = storeRef.current.runtime;
    const payload = buildStreamSandboxPayload({
      ctx: activeCtx,
      runtime: latestRuntime,
      gamertag1: tag1,
      gamertag2: tag2,
      source1,
      source2,
      embedUrl1: probeEmbedUrl(source1, latestRuntime.elapsedSeconds),
      embedUrl2: probeEmbedUrl(source2, latestRuntime.elapsedSeconds),
      sentAt: new Date(at).toISOString(),
      mode: modeRef.current,
      realHud: {
        player1: realLaneRef.current.player1?.result ?? null,
        player2: realLaneRef.current.player2?.result ?? null,
      },
    });
    const timeoutId = window.setTimeout(() => controller.abort(), 15000);

    try {
      const sameOrigin = target.startsWith('/') || (() => {
        try {
          return new URL(target, window.location.origin).origin === window.location.origin;
        } catch {
          return false;
        }
      })();
      const authHeaders = sameOrigin ? await aiWorkerAuthHeaders() : {};
      const res = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...authHeaders },
        body: JSON.stringify(payload),
        signal: controller.signal,
        cache: 'no-store',
      });
      const text = await res.text();
      const ms = Math.round(performance.now() - startedAt);
      if (seq !== endpointSeq.current) return;
      let displayBody = text;
      if (text.trim()) {
        try {
          displayBody = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          displayBody = text;
        }
      } else {
        displayBody = '(empty response body)';
      }
      setEndpointResult({
        url: target,
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        ms,
        at,
        contentType: res.headers.get('content-type') ?? '',
        body: displayBody,
      });
      appendLog(
        {
          kind: 'endpoint',
          title: `AI endpoint responded · HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`,
          detail: `POST ${target} · ${ms} ms · sent T+${latestRuntime.elapsedSeconds}s from both active streams.`,
        },
        at,
      );
    } catch (caught) {
      if (seq !== endpointSeq.current) return;
      const ms = Math.round(performance.now() - startedAt);
      const isAbort = (caught as { name?: string } | null)?.name === 'AbortError';
      const message = isAbort
        ? 'Request timed out after 15s (or was cancelled).'
        : caught instanceof Error
          ? caught.message
          : 'Network request failed.';
      setEndpointResult({
        url: target,
        ok: false,
        status: null,
        statusText: '',
        ms,
        at,
        contentType: '',
        body: '',
        error: message,
      });
      appendLog(
        {
          kind: 'endpoint',
          title: 'AI endpoint request failed',
          detail: `POST ${target} · ${message} Check the URL, CORS settings, or mixed-content rules (an HTTPS page cannot POST to HTTP).`,
        },
        at,
      );
    } finally {
      window.clearTimeout(timeoutId);
      if (endpointAbortRef.current === controller) endpointAbortRef.current = null;
      if (seq === endpointSeq.current) setEndpointSending(false);
    }
  };

  const updateLink = (slot: WatchSlot, value: string) => {
    if (slot === 'player1') setLink1(value);
    else setLink2(value);
    setStartAttempted(false);
    setFormError('');
  };
  const updateTag = (slot: WatchSlot, value: string) => {
    if (slot === 'player1') setTag1(value);
    else setTag2(value);
    setFormError('');
  };

  const playerCards = [
    {
      slot: 'player1' as const,
      number: 1 as const,
      link: link1,
      tag: tag1,
      source: source1,
      sourceLabel: sourceLabel1,
      formEmbedUrl: formEmbedUrl1,
      vodInfo: source1?.kind === 'vod' && vodInfo1?.id === source1.videoId ? vodInfo1 : null,
    },
    {
      slot: 'player2' as const,
      number: 2 as const,
      link: link2,
      tag: tag2,
      source: source2,
      sourceLabel: sourceLabel2,
      formEmbedUrl: formEmbedUrl2,
      vodInfo: source2?.kind === 'vod' && vodInfo2?.id === source2.videoId ? vodInfo2 : null,
    },
  ];

  /* ---------------------------------- JSX ---------------------------------- */
  return (
    <div className="sbs">
      <Panel
        eyebrow="STAFF LAB · ZERO-RISK SIMULATION"
        title="AI Stream Sandbox"
        subtitle="Paste any two Twitch live channels or recorded VOD / Highlight links, pick a game, format card, rule pills and win condition from the H2H Format Builder, and audit live points, prize math and raw AI endpoint JSON. This sandbox never touches real wallets, matches, escrow or prize payments."
        actions={
          <>
            {aiWaking && <StatusPill tone="cyan">Waking AI Referee (~15s)...</StatusPill>}
            <StatusPill tone="amber">SANDBOX ONLY · NO REAL FUNDS</StatusPill>
          </>
        }
        className="sbs-setup-panel"
      >
        <form
          className="sbs-form"
          onSubmit={(event) => {
            event.preventDefault();
            handleStart();
          }}
          noValidate
        >
          <div className="sbs-setup-grid">
            <div className="adm-field sbs-span-4">
              <label className="field-label" htmlFor="sbs-game">
                GAME TITLE
              </label>
              <div className="select-wrap">
                <select
                  id="sbs-game"
                  className="field-input field-select"
                  value={gameSource.id}
                  onChange={(event) => handleGameChange(event.target.value)}
                >
                  {builderGames.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.icon ?? '🎮'} {item.name}
                      {item.status === 'maintenance' ? ' (maintenance)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <span className="sbs-field-hint">
                <Layers size={12} aria-hidden="true" />
                <span>
                  Linked to the H2H Format Builder (Game Builder). Switching the game loads its format cards, rule pills
                  and win conditions.
                </span>
              </span>
            </div>

            <div className="adm-field sbs-span-4">
              <label className="field-label" htmlFor="sbs-format">
                MATCH FORMAT &amp; RULE
              </label>
              <div className="select-wrap">
                <select
                  id="sbs-format"
                  className="field-input field-select"
                  value={formatCard.id}
                  onChange={(event) => handleFormatChange(event.target.value)}
                >
                  {formatCards.map((card) => (
                    <option key={card.id} value={card.id}>
                      {card.name}
                    </option>
                  ))}
                </select>
              </div>
              <span className="sbs-field-hint">
                <span>
                  {formatCard.isFallback
                    ? 'Built-in fallback card (no active H2H Format Builder card for this game)'
                    : 'From the H2H Format Builder'}{' '}
                  · {teamSizeLabel(formatCard.teamSize)} ·{' '}
                  {formatCard.scoreType === 'kill-race' ? 'Kill race' : 'Direct match'}
                  {formatCard.badge ? ` · Badge: ${formatCard.badge}` : ''}.{' '}
                  {formatCard.rulePills.length > 0
                    ? `Rule pills: ${formatCard.rulePills.join(' · ')}.`
                    : 'No rule pills set on this card.'}
                </span>
              </span>
            </div>

            <div className="adm-field sbs-span-4">
              <label className="field-label" htmlFor="sbs-win-condition">
                WIN CONDITION
              </label>
              <div className="select-wrap">
                <select
                  id="sbs-win-condition"
                  className="field-input field-select"
                  value={winCondition.id}
                  onChange={(event) => handleWinConditionChange(event.target.value)}
                >
                  {winOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                      {winConditionOptionSuffix(option.source)}
                    </option>
                  ))}
                </select>
              </div>
              <span className="sbs-field-hint">
                {winCondition.note}. {winConditionSourceLabel(winCondition.source)}.
              </span>
            </div>

            <div className="adm-field sbs-span-3">
              <label className="field-label" htmlFor="sbs-wager">
                ENTRY FEE ($) · PER PLAYER
              </label>
              <input
                id="sbs-wager"
                className="field-input"
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                value={wagerInput}
                disabled={stakesLocked}
                onChange={(event) => setWagerInput(event.target.value)}
                onBlur={() => setWagerInput(String(clampWager(Number.parseFloat(wagerInput))))}
              />
              <span className="sbs-field-hint">
                {stakesLocked
                  ? 'Entry fees are locked for this test session. Press Reset & Clear to change them.'
                  : `Default $50. ${
                      payout.isTeam
                        ? `${payout.playersPerSide}v${payout.playersPerSide} = ${payout.totalPlayers} players × entry fee.`
                        : '1v1 = 2 players × entry fee.'
                    }`}
              </span>
            </div>

            <div className="adm-field sbs-span-3">
              <label className="field-label" htmlFor="sbs-fee">
                PLATFORM FEE (%)
              </label>
              <input
                id="sbs-fee"
                className="field-input"
                type="number"
                min="0"
                max="100"
                step="0.1"
                inputMode="decimal"
                value={feeInput}
                disabled={stakesLocked}
                onChange={(event) => setFeeInput(event.target.value)}
                onBlur={() => setFeeInput(String(clampFeePct(Number.parseFloat(feeInput))))}
              />
              <span className="sbs-field-hint">
                {stakesLocked
                  ? 'Entry fees are locked for this test session. Press Reset & Clear to change them.'
                  : 'Default 10%. Fee comes out of the Total Prize Pool.'}
              </span>
            </div>

            <div className="sbs-payout-cards sbs-span-6">
              <div className="sbs-payout-card">
                <span>TOTAL PRIZE POOL</span>
                <strong>{money(payout.totalPot)}</strong>
                <em>
                  {payout.isTeam
                    ? `2 sides × ${payout.playersPerSide} players × ${money(payout.wagerPerPlayer)}`
                    : `2 players × ${money(payout.wagerPerPlayer)}`}
                </em>
              </div>
              <div className="sbs-payout-card is-payout">
                <span>WINNER PRIZE</span>
                <strong>{money(payout.netWinnerPayout)}</strong>
                <em>
                  {payout.feePct}% fee retained ({money(payout.feeAmount)})
                  {payout.isTeam ? ` · ${money(payout.perTeammatePayout)} per teammate` : ''}
                </em>
              </div>
            </div>

            <div className="sbs-rule-banner sbs-span-12">
              <span className="sbs-rule-icon" aria-hidden="true">
                {game.icon}
              </span>
              <div className="sbs-rule-copy">
                <strong>
                  {game.name} · {formatCard.name} · {winCondition.label}
                </strong>
                <div className="sbs-builder-pills">
                  <span className="sbs-builder-src">
                    <Layers size={11} aria-hidden="true" />{' '}
                    {formatCard.isFallback ? 'BUILT-IN FALLBACK CARD' : 'H2H FORMAT BUILDER'}
                  </span>
                  {formatCard.badge && <span className="sbs-builder-pill is-badge">{formatCard.badge}</span>}
                  {formatCard.rulePills.map((pill) => (
                    <span key={pill} className={`sbs-builder-pill ${pill === winCondition.pill ? 'is-win' : ''}`}>
                      {pill}
                    </span>
                  ))}
                  {placementMode && <span className="sbs-builder-pill is-win">Kills + Placement Points</span>}
                  {formatCard.rulePills.length === 0 && !placementMode && (
                    <span className="sbs-builder-pill is-empty">No rule pills set</span>
                  )}
                </div>
                <p>{rulesetSummary(ctx)}</p>
              </div>
              <span className="sbs-rule-target">
                {winCondition.target !== null
                  ? `FIRST TO ${winCondition.target}`
                  : placementMode
                    ? 'PLACEMENT SETTLED'
                    : 'MANUAL SETTLE'}
              </span>
            </div>
          </div>

          <div className="sbs-players-head">
            <div>
              <span className="eyebrow">PLAYER SOURCES + REQUIRED GAMERTAGS</span>
              <p>
                Live channel URLs (or raw usernames) render with <code>?channel=username</code>. Recorded VOD /
                Highlight links (or raw numeric video IDs) render with <code>?video=123456789</code>.
              </p>
            </div>
          </div>

          <div className="sbs-player-grid">
            {playerCards.map((card) => {
              const linkBlank = card.link.trim().length === 0;
              const linkBad = (!linkBlank && !card.source) || (startAttempted && !card.source);
              const tagMissing = startAttempted && !card.tag.trim();
              const sourceParam = card.source ? twitchSourceEmbedParam(card.source) : '';
              return (
                <div key={card.slot} className={`sbs-player-form ${card.slot === 'player1' ? 'p1' : 'p2'}`}>
                  <div className="sbs-player-form-head">
                    <span className={`watch-stage-p ${card.slot === 'player1' ? 'p1' : 'p2'}`}>P{card.number}</span>
                    <div>
                      <strong>Player {card.number}</strong>
                      <span>{card.slot === 'player1' ? 'Top video' : 'Bottom video'} · Twitch source + required gamertag</span>
                    </div>
                  </div>
                  <div className="sbs-player-fields">
                    <div className="adm-field">
                      <label className="field-label" htmlFor={`sbs-link-${card.number}`}>
                        <Link2 size={12} aria-hidden="true" /> PLAYER {card.number} VIDEO LINK OR CHANNEL
                      </label>
                      <input
                        id={`sbs-link-${card.number}`}
                        className={`field-input ${linkBad ? 'sbs-input-bad' : ''}`}
                        type="text"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="https://twitch.tv/username or https://twitch.tv/videos/123456789"
                        value={card.link}
                        onChange={(event) => updateLink(card.slot, event.target.value)}
                        aria-invalid={linkBad}
                        aria-describedby={`sbs-link-hint-${card.number}`}
                      />
                      {linkBad ? (
                        <span id={`sbs-link-hint-${card.number}`} className="sbs-field-hint is-bad">
                          <AlertTriangle size={12} aria-hidden="true" />
                          {linkBlank
                            ? 'Player link is required. Paste a Twitch live URL / raw channel name or a VOD / Highlight link.'
                            : 'Not a valid Twitch source. Try https://twitch.tv/username, username, https://twitch.tv/videos/123456789 or 123456789.'}
                        </span>
                      ) : card.source ? (
                        <span id={`sbs-link-hint-${card.number}`} className="sbs-field-hint is-ok">
                          <CheckCircle2 size={12} aria-hidden="true" />
                          <span>
                            Detected: <strong>{card.sourceLabel}</strong> · <code>{sourceParam}</code>
                            {card.vodInfo ? (
                              <>
                                {' '}· VOD length <strong>{formatClock(card.vodInfo.lengthSeconds)}</strong>
                                {card.vodInfo.title ? ` · ${card.vodInfo.title}` : ''}
                              </>
                            ) : null}
                          </span>
                        </span>
                      ) : (
                        <span id={`sbs-link-hint-${card.number}`} className="sbs-field-hint">
                          Raw channel names and numeric VOD IDs work too. Twitch Highlights are /videos/&lt;id&gt; links.
                        </span>
                      )}
                      {card.source && (
                        <span className="sbs-embed-line" title={`Embed URL with parent: ${card.formEmbedUrl}`}>
                          <em>Embed:</em> <code>{card.formEmbedUrl}</code>
                        </span>
                      )}
                    </div>

                    <div className="adm-field">
                      <label className="field-label" htmlFor={`sbs-tag-${card.number}`}>
                        IN-GAME GAMERTAG (REQUIRED)
                      </label>
                      <input
                        id={`sbs-tag-${card.number}`}
                        className={`field-input ${tagMissing ? 'sbs-input-bad' : ''}`}
                        type="text"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={game.gamertagPlaceholder}
                        value={card.tag}
                        onChange={(event) => updateTag(card.slot, event.target.value)}
                        aria-invalid={tagMissing}
                        aria-describedby={`sbs-tag-hint-${card.number}`}
                      />
                      <span id={`sbs-tag-hint-${card.number}`} className={`sbs-field-hint ${tagMissing ? 'is-bad' : ''}`}>
                        {tagMissing ? (
                          <>
                            <AlertTriangle size={12} aria-hidden="true" /> Player {card.number} gamertag is required.
                          </>
                        ) : (
                          `${game.gamertagHelp} · shown on the scoreboard and HUD check.`
                        )}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="sbs-mode-row">
            <div className="sbs-mode-box">
              <div className="sbs-mode-head">
                <span className="field-label">TESTING MODE</span>
                <span className={`sbs-mode-pill ${mode}`}>
                  {mode === 'real'
                    ? 'REAL HUD · LOCAL AI READ'
                    : mode === 'vision'
                      ? 'REAL WORKER · LIVE OCR + BOXES'
                      : 'EMBED · MANUAL SCORE EVENTS'}
                </span>
              </div>
              <div className="sbs-mode-toggle" role="group" aria-label="Testing mode">
                <button
                  type="button"
                  className={mode === 'embed' ? 'is-active' : ''}
                  aria-pressed={mode === 'embed'}
                  disabled={runtime.phase !== 'idle'}
                  title={runtime.phase !== 'idle' ? 'Pause or reset the run before changing the testing mode' : undefined}
                  onClick={() => handleModeChange('embed')}
                >
                  <Clapperboard size={14} aria-hidden="true" />
                  <span>Twitch Embed + Manual Score Events</span>
                </button>
                <button
                  type="button"
                  className={mode === 'real' ? 'is-active' : ''}
                  aria-pressed={mode === 'real'}
                  disabled={runtime.phase !== 'idle'}
                  title={runtime.phase !== 'idle' ? 'Pause or reset the run before changing the testing mode' : undefined}
                  onClick={() => handleModeChange('real')}
                >
                  <ScanLine size={14} aria-hidden="true" />
                  <span>Real HUD Read (BO6 Gun Game)</span>
                </button>
                <button
                  type="button"
                  className={mode === 'vision' ? 'is-active' : ''}
                  aria-pressed={mode === 'vision'}
                  disabled={runtime.phase !== 'idle'}
                  title={runtime.phase !== 'idle' ? 'Pause or reset the run before changing the testing mode' : undefined}
                  onClick={() => handleModeChange('vision')}
                >
                  <Radio size={14} aria-hidden="true" />
                  <span>Real AI Vision Worker (Live / VOD)</span>
                </button>
              </div>
              <p className="sbs-mode-note">
                {mode === 'embed'
                  ? 'Plays the two real Twitch links. No automatic scoring events: the 3-second tick logs the calculation, and you trigger score events with the manual +1 buttons or Trigger Win.'
                  : mode === 'vision'
                    ? `Opens two ephemeral sandbox sessions on the Python AI Vision Worker for live Twitch channels or recorded VODs. Shows real worker frames with OCR bounding-box overlays, real confidence scores, live integrity checks, H2H + Tournament rule simulations and an interactive tie-breaker simulator. Zero wallet, escrow or settlement impact. The worker must run locally (${VISION_START_COMMAND}); Vite proxies /vision to http://127.0.0.1:8000.`
                    : 'Reads the real kill counts from both VODs with the free local AI reader (no API key) and replays them on the sandbox clock. Limits: Black Ops 6 Gun Game HUD only, POV (yellow highlighted) row only, HUD sampled every 2 seconds so counts can trail the video by a few seconds and early kills can land late, VODs up to 20 minutes (a 5-minute VOD takes about 30–90s to read; longer VODs take longer), and the Twitch embed can sit a few seconds behind the sandbox clock. Press “Read Both VODs” first.'}
              </p>
            </div>

            <div className="sbs-controls-box">
              <span className="field-label">PLAYBACK &amp; SIMULATION CONTROLS</span>
              <div className="sbs-controls">
                <button
                  type="submit"
                  className="btn btn-primary sbs-control-btn"
                  disabled={runtime.phase !== 'idle' || finalWinner !== null}
                  title={
                    runtime.phase === 'running'
                      ? 'Videos are running — use Pause / Resume'
                      : runtime.phase === 'paused'
                        ? 'Videos are paused — use Pause / Resume'
                        : finalWinner !== null
                          ? 'Match is final — press Reset & Clear to run a new test'
                          : 'Load both Twitch sources together at T+0s'
                  }
                >
                  <Play size={15} aria-hidden="true" /> Sync &amp; Start Both Videos
                </button>
                <button
                  type="button"
                  className="btn btn-ghost sbs-control-btn"
                  onClick={handlePauseResume}
                  disabled={runtime.phase === 'idle' || (vodEnded && runtime.phase === 'running')}
                  title={
                    vodEnded && runtime.phase === 'running'
                      ? 'VOD ended — the clock is frozen. Use Reset & Clear for a new test.'
                      : runtime.phase === 'running'
                        ? 'Pause the videos and clock'
                        : runtime.phase === 'paused'
                          ? vodEnded
                            ? 'VOD ended — resuming keeps the clock frozen'
                            : 'Resume the videos and clock'
                          : 'Start the videos first'
                  }
                >
                  {runtime.phase === 'paused' ? (
                    <Play size={15} aria-hidden="true" />
                  ) : (
                    <Pause size={15} aria-hidden="true" />
                  )}{' '}
                  Pause / Resume
                </button>
                <button type="button" className="btn btn-ghost danger-ghost sbs-control-btn" onClick={handleReset}>
                  <RotateCcw size={15} aria-hidden="true" /> Reset &amp; Clear
                </button>
              </div>
              <div className="sbs-controls-foot">
                <button
                  type="button"
                  className="sbs-adv-toggle"
                  onClick={() => setAdvancedOpen((value) => !value)}
                  aria-expanded={advancedOpen}
                  aria-controls="sbs-advanced-panel"
                >
                  {advancedOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                  Advanced settings · Override Parent Domain
                </button>
                <span className="sbs-controls-hint">
                  {runtime.phase === 'running'
                    ? vodEnded
                      ? `T+${runtime.elapsedSeconds}s · VOD ended · clock + ${mode === 'real' ? 'real HUD replay' : 'AI scan'} frozen`
                      : `T+${runtime.elapsedSeconds}s · ${
                          mode === 'real' ? 'real HUD replay · local AI reader' : 'calculation tick every 3s'
                        }`
                    : runtime.phase === 'paused'
                      ? mode === 'vision'
                        ? 'Vision Worker sessions closed · press Resume to reopen ephemeral sessions'
                        : `Held at T+${runtime.elapsedSeconds}s · press Resume`
                      : mode === 'vision'
                        ? 'Idle · fill both players and press Sync & Start to open real worker sessions'
                        : mode === 'real'
                        ? realReadsReady
                          ? `Idle · both VODs read · press Sync & Start to replay the real HUD counts${vodEndSeconds !== null ? ` · VOD timeline ${vodEndClock}` : ''}`
                          : 'Idle · read both VODs, then press Sync & Start'
                        : vodEndSeconds !== null
                          ? `Idle · VOD timeline ${vodEndClock} · fill both players and press Sync & Start`
                          : 'Idle · fill both players and press Sync & Start'}
                </span>
              </div>
            </div>
          </div>

          {mode === 'real' && (
            <div className="sbs-real-read">
              <div className="sbs-real-head">
                <div>
                  <span className="field-label">
                    <ScanLine size={12} aria-hidden="true" /> REAL HUD READ · LOCAL AI READER (NO API KEY)
                  </span>
                  <p className="sbs-real-note">
                    Reads each Twitch VOD once on demand with the free local reader (<code>POST /clip-review/sandbox-scan</code>):
                    it downloads the VOD, reads the {REAL_HUD_GAME} HUD of the POV player’s highlighted row every 2 seconds, and
                    builds the real kill timeline. When the replay runs, the sandbox adds each real kill when its clock reaches
                    that moment in the video, so the scoreboard follows the video HUD counts within a few seconds (early kills
                    can land late). One full VOD per read, up to 20 minutes; a 5-minute VOD takes about 30–90 s to read on CPU
                    and longer VODs take longer.
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm sbs-real-scan-btn"
                  onClick={() => void handleReadVods()}
                  disabled={realScanning || realScanBusyRef.current || runtime.phase !== 'idle'}
                  title={
                    runtime.phase !== 'idle'
                      ? 'Real HUD reads can run only while the sandbox is idle. Press Reset & Clear first.'
                      : 'Read the BO6 Gun Game HUD of both VODs with the local AI reader'
                  }
                >
                  {realScanning ? (
                    <Loader2 size={14} className="spin" aria-hidden="true" />
                  ) : (
                    <ScanLine size={14} aria-hidden="true" />
                  )}
                  {realScanning ? 'Reading VODs…' : realReadsReady ? 'Re-read Both VODs' : 'Read Both VODs'}
                </button>
              </div>
              <div className="sbs-real-lanes">
                {playerCards.map((card) => {
                  const scan = card.source?.kind === 'vod' ? realScans[card.source.videoId] : undefined;
                  const result = scan?.status === 'done' ? scan.result : null;
                  const isReading = scan?.status === 'scanning';
                  const offset = card.source ? twitchSourceStartSeconds(card.source) : 0;
                  const shownKills = result ? realHudKillsAt(result, runtime.elapsedSeconds + offset) : 0;
                  const nextKill = result ? realHudNextKill(result, runtime.elapsedSeconds + offset) : null;
                  const readElapsed =
                    isReading && scan?.startedAt ? Math.max(0, Math.round((Date.now() - scan.startedAt) / 1000)) : null;
                  return (
                    <div
                      key={card.slot}
                      className={`sbs-real-lane ${card.slot === 'player1' ? 'p1' : 'p2'} ${
                        result ? 'is-ready' : scan?.status === 'error' ? 'is-error' : ''
                      }`}
                    >
                      <div className="sbs-real-lane-head">
                        <span className={`watch-stage-p ${card.slot === 'player1' ? 'p1' : 'p2'}`}>P{card.number}</span>
                        <strong>Player {card.number} VOD</strong>
                        <span className="sbs-real-status">
                          {isReading ? (
                            <>
                              <Loader2 size={12} className="spin" aria-hidden="true" /> READING… {readElapsed ?? 0}s
                            </>
                          ) : result ? (
                            <>
                              <CheckCircle2 size={12} aria-hidden="true" /> READY
                            </>
                          ) : scan?.status === 'error' ? (
                            <>
                              <AlertTriangle size={12} aria-hidden="true" /> FAILED
                            </>
                          ) : card.source?.kind === 'vod' ? (
                            'NOT READ'
                          ) : (
                            'NEEDS VOD LINK'
                          )}
                        </span>
                      </div>
                      {!card.source ? (
                        <p className="sbs-real-lane-body">Paste Player {card.number}’s Twitch VOD link (twitch.tv/videos/…) above.</p>
                      ) : card.source.kind !== 'vod' ? (
                        <p className="sbs-real-lane-body">
                          Real HUD Read needs a recorded Twitch VOD link (twitch.tv/videos/…). Live channels and clips are not
                          supported by the local reader.
                        </p>
                      ) : result ? (
                        <div className="sbs-real-lane-body">
                          <span>
                            <strong>
                              {result.finalKills ?? result.liveKills} real {result.finalKills === 1 ? 'kill' : 'kills'}
                            </strong>{' '}
                            · {result.events.length} HUD kill steps
                            {result.final
                              ? ` · final read from the ${REAL_HUD_SOURCE_LABEL[result.final.source] ?? 'end screen'} at ${formatClock(result.final.at)}`
                              : result.finalKills !== null
                                ? ' · end-screen final not confirmed (last live HUD value)'
                                : ''}
                            {result.elapsedSeconds !== null ? ` · read in ${Math.round(result.elapsedSeconds)}s` : ''}
                          </span>
                          <span className="sbs-real-timeline">
                            {result.events.map((event) => `T+${formatClock(event.t)} → ${event.kills}`).join(' · ')}
                          </span>
                          <span className="sbs-real-now">
                            Scoreboard now: <strong>{shownKills}</strong> real {shownKills === 1 ? 'kill' : 'kills'}
                            {nextKill
                              ? ` · next kill at T+${formatClock(nextKill.at)} → ${nextKill.kills}`
                              : ' · real timeline complete'}
                          </span>
                          {result.warnings.length > 0 && <em className="sbs-real-warn">{result.warnings.join(' ')}</em>}
                        </div>
                      ) : scan?.status === 'error' ? (
                        <p className="sbs-real-lane-body is-bad">{scan.error}</p>
                      ) : isReading ? (
                        <p className="sbs-real-lane-body">
                          Reading the BO6 Gun Game HUD of VOD {card.source.videoId}… about 30–90 s for a 5-minute VOD, longer
                          for long VODs. Keep this tab open.
                        </p>
                      ) : (
                        <p className="sbs-real-lane-body">
                          VOD {card.source.videoId} is not read yet. Press <strong>Read Both VODs</strong>.
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="sbs-real-hint">
                <Lock size={12} aria-hidden="true" /> The local reader must run on this machine:{' '}
                <code>{REAL_HUD_START_COMMAND}</code>
                {game.metric !== 'kills'
                  ? ` · The selected game scores by ${game.metric}; each real kill will add +1 ${game.unit.toLowerCase()} to the scoreboard. Pick a kill-based game to match the HUD.`
                  : ''}
              </p>
            </div>
          )}

          {advancedOpen && (
            <div className="sbs-adv-panel" id="sbs-advanced-panel">
              <div className="adm-field sbs-adv-field">
                <label className="field-label" htmlFor="sbs-parent-override">
                  OVERRIDE PARENT DOMAIN
                </label>
                <input
                  id="sbs-parent-override"
                  className={`field-input ${overrideInvalid ? 'sbs-input-bad' : ''}`}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={currentHostname}
                  value={parentOverride}
                  onChange={(event) => setParentOverride(event.target.value)}
                  aria-describedby="sbs-parent-hint"
                />
                <span id="sbs-parent-hint" className={`sbs-field-hint ${overrideInvalid ? 'is-bad' : ''}`}>
                  {overrideInvalid ? (
                    <>
                      <AlertTriangle size={12} aria-hidden="true" /> That parent domain is not valid, so{' '}
                      <code>{currentHostname}</code> is still used.
                    </>
                  ) : (
                    <>
                      Leave blank to pass <code>window.location.hostname</code> automatically. For iframe previews, enter
                      the top-level page host; comma-separated domains are added as multiple <code>parent</code> params.
                    </>
                  )}
                </span>
              </div>
              <div className="sbs-adv-info">
                <div>
                  <span>WINDOW.LOCATION.HOSTNAME</span>
                  <strong>{currentHostname}</strong>
                </div>
                <div>
                  <span>EFFECTIVE TWITCH PARENT PARAM</span>
                  <strong>{effectiveParents.join(', ')}</strong>
                </div>
                <p>
                  Every embed URL below is built with the effective parent. Twitch rejects players when the embedding
                  domain is missing from <code>parent=</code>.
                </p>
              </div>
            </div>
          )}

          {formError && (
            <p className="adm-error sbs-form-error" role="alert">
              <AlertTriangle size={14} aria-hidden="true" /> <span>{formError}</span>
            </p>
          )}

        </form>
      </Panel>

      {mode === 'vision' ? (
        <VisionSandboxInspector
          ref={inspectorRef}
          gameId={game.id}
          gameName={game.name}
          primaryLabel={format === 'br-points' ? 'POINTS' : game.metric === 'kills' ? 'KILLS' : game.metric === 'rounds' ? 'ROUNDS' : 'POINTS'}
          formatLabel={formatCard.name}
          winConditionLabel={winCondition.label}
          tieKind={visionTieKind}
          p1Link={link1}
          p2Link={link2}
          tag1={tag1}
          tag2={tag2}
          payout={payout}
          logs={logs}
          onAudit={handleVisionAudit}
        />
      ) : (
      <>
      <div className="sbs-workspace">
        <section className="glass-panel sbs-preview-shell" aria-label="Live spectator preview">
          <header className="sbs-preview-head">
            <div>
              <span className="eyebrow">LIVE SPECTATOR PREVIEW</span>
              <h2>Stacked Dual-Twitch + Live AI Scoreboard</h2>
              <p>
                Player 1 on top, Player 2 below, with the same scoreboard bar and stage styling used by the public{' '}
                <code>/watch</code> page. Sandbox data only.
              </p>
            </div>
            <div className="sbs-preview-head-side">
              <StatusPill tone={statusPill.tone}>{statusPill.label}</StatusPill>
              <span className="sbs-clock-chip">
                <Activity size={13} aria-hidden="true" /> T+{runtime.elapsedSeconds}s
              </span>
            </div>
          </header>

          <div className="sbs-preview-body">
            <div className="watch-videos sbs-videos">
              <div className="sbs-player-block">
                <SandboxStage
                  slot="player1"
                  gamertag={tag1}
                  source={source1}
                  embedUrl={embedUrl1}
                  playNonce={syncKey}
                  phase={runtime.phase}
                  isWinner={finalWinner === 'player1'}
                />
                <TelemetryStrip
                  number={1}
                  source={source1}
                  sourceLabel={sourceLabel1}
                  elapsedSeconds={timestamp1}
                />
              </div>

              <div className="sbs-player-block">
                <SandboxStage
                  slot="player2"
                  gamertag={tag2}
                  source={source2}
                  embedUrl={embedUrl2}
                  playNonce={syncKey}
                  phase={runtime.phase}
                  isWinner={finalWinner === 'player2'}
                />
                <TelemetryStrip
                  number={2}
                  source={source2}
                  sourceLabel={sourceLabel2}
                  elapsedSeconds={timestamp2}
                />
              </div>
            </div>

            <div className="watch-board-wrap sbs-board-wrap">
              <WatchScoreboard
                match={watchMatch}
                state={watchState}
                feePct={payout.feePct}
                onChallenge={handlePreviewChallenge}
              />
            </div>

            <p className="sbs-preview-foot">
              Winner banner, leader highlight, entry fees and prize all reuse <code>WatchScoreboard</code> from{' '}
              <code>/watch</code>. “Challenge / Start Match” is preview-only here: a click never creates a match or moves
              money.
            </p>
          </div>
        </section>

        <Panel
          eyebrow="LIVE AUDIT · 3-SECOND AI SCAN"
          title="AI Logic & Math Inspector"
          subtitle="Step-by-step point math, manual triggers, raw AI endpoint responses and the timestamped prize audit trail."
          actions={<StatusPill tone={statusPill.tone}>{statusPill.label}</StatusPill>}
          className="sbs-inspector-panel"
        >
          <div className="sbs-inspector">
            <div className="sbs-insp-stats">
              <div className="sbs-insp-stat">
                <span>SYNCED CLOCK</span>
                <strong>{runtime.elapsedSeconds}s</strong>
                <em>{formatClock(runtime.elapsedSeconds)} elapsed</em>
              </div>
              <div className="sbs-insp-stat">
                <span>{mode === 'real' ? 'REAL HUD REPLAY' : 'AI SCAN CADENCE'}</span>
                <strong>{mode === 'real' ? '1s' : '3s'}</strong>
                <em>{mode === 'real' ? 'Real HUD kills apply on the clock tick' : 'Calc log every 3s'}</em>
              </div>
            </div>

            <p className="sbs-formula-subnote sbs-pace-note">
              {mode === 'real' ? (
                <>
                  <strong>Real HUD read:</strong> {REAL_HUD_GAME} POV kills read by the local AI reader from each VOD and
                  replayed on the sandbox clock (1-second tick); the 3-second tick still logs the formula. The scoreboard
                  follows the video HUD counts as the clock passes each real kill.{' '}
                  {realReadsReady ? 'Both VODs are read and ready.' : 'Read both VODs before starting.'}
                  {vodEndSeconds !== null
                    ? ` With two recorded VODs, the clock and replay stop at the shorter VOD (${vodEndClock}).`
                    : ''}
                </>
              ) : (
                <>
                  <strong>Manual scoring:</strong> the {SANDBOX_TICK_MS / 1000}-second tick logs the calculation and never adds
                  score events. Use the manual +1 buttons, Set Placement or Trigger Win.{' '}
                  {vodEndSeconds !== null
                    ? `With two recorded VODs, the clock stops at the shorter VOD (${vodEndClock}).`
                    : ''}
                </>
              )}
            </p>

            {vodEnded && !finalWinner && (
              <div className="sbs-callout is-warn" role="status">
                <AlertTriangle size={16} aria-hidden="true" />
                <div>
                  <strong>
                    VOD ended · {mode === 'real' ? 'real HUD replay' : 'clock'} frozen at T+{runtime.elapsedSeconds}s
                  </strong>
                  <span>
                    {mode === 'real' ? 'All real kills up to the end of the recorded timeline were applied. ' : ''}
                    Recorded timeline finished at {vodEndClock} ({vodEndSeconds}s — the shorter VOD). Press{' '}
                    <em>Trigger Win</em> to settle the current leader
                    {runtime.suddenDeath ? '; on a tie it arms sudden death' : ''}
                    {placementMode &&
                    (runtime.players.player1.placement === null || runtime.players.player2.placement === null)
                      ? ', or Set Placement to apply Battle Royale placement points'
                      : ''}
                    . Manual +1 buttons and Reset &amp; Clear stay available.
                  </span>
                </div>
              </div>
            )}

            <section className="sbs-section" aria-labelledby="sbs-formula-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">STEP-BY-STEP LIVE MATH</span>
                  <h3 id="sbs-formula-title">Live Point Formula Breakdown</h3>
                </div>
                <span className="sbs-sec-pill">
                  {formatCard.name} · {winCondition.label}
                </span>
              </div>

              <div className="sbs-formulas">
                <div className="sbs-formula-row p1">
                  <span className="sbs-formula-p">P1</span>
                  <code>{formula1}</code>
                  <strong>
                    {score1} {score1 === 1 ? 'pt' : 'pts'}
                  </strong>
                </div>
                <div className="sbs-formula-row p2">
                  <span className="sbs-formula-p">P2</span>
                  <code>{formula2}</code>
                  <strong>
                    {score2} {score2 === 1 ? 'pt' : 'pts'}
                  </strong>
                </div>
              </div>

              <p className="sbs-formula-note">
                <strong>{standingsText(runtime, ctx)}</strong>
                {runtime.suddenDeath ? ' · SUDDEN DEATH armed: next score wins.' : '.'} {winConditionHint(ctx)}
              </p>

              {finalWinner && (
                <div className="sbs-callout is-ok" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <div>
                    <strong>
                      Final: {slotLabel(finalWinner)} wins {money(payout.netWinnerPayout)}
                    </strong>
                    <span>
                      Total Prize Pool {money(payout.totalPot)} · {payout.feePct}% Platform Fee Retained{' '}
                      {money(payout.feeAmount)} · Net Winner Prize {money(payout.netWinnerPayout)}
                      {payout.isTeam ? ` (${money(payout.perTeammatePayout)} per teammate)` : ''}.
                    </span>
                  </div>
                </div>
              )}
              {!finalWinner && runtime.suddenDeath && (
                <div className="sbs-callout is-warn" role="status">
                  <AlertTriangle size={16} aria-hidden="true" />
                  <div>
                    <strong>Sudden death armed</strong>
                    <span>
                      Scores are tied. The next score decides the winner. Trigger Win on a tie arms this state; use +1{' '}
                      {game.unit} P1 / P2 to break it.
                    </span>
                  </div>
                </div>
              )}
              <div className="sbs-payout-strip" aria-label="Live prize math">
                <div>
                  <span>TOTAL PRIZE POOL</span>
                  <strong>{money(payout.totalPot)}</strong>
                </div>
                <div>
                  <span>PLATFORM FEE RETAINED ({payout.feePct}%)</span>
                  <strong>{money(payout.feeAmount)}</strong>
                </div>
                <div>
                  <span>NET WINNER PRIZE</span>
                  <strong>{money(payout.netWinnerPayout)}</strong>
                </div>
              </div>
              {payout.isTeam && (
                <p className="sbs-formula-subnote">
                  <strong>
                    {payout.playersPerSide}v{payout.playersPerSide} split:
                  </strong>{' '}
                  {money(payout.wagerPerPlayer)} per player × {payout.totalPlayers} players ={' '}
                  {money(payout.totalPot)} Total Prize Pool → {money(payout.netWinnerPayout)} winner side →{' '}
                  {money(payout.perTeammatePayout)} per teammate.
                </p>
              )}
              <p className="sbs-formula-subnote">
                <strong>Ruleset:</strong> {rulesetSummary(ctx)}
              </p>
            </section>

            <section className="sbs-section" aria-labelledby="sbs-triggers-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">ON-DEMAND EVENTS</span>
                  <h3 id="sbs-triggers-title">Manual Event Triggers</h3>
                </div>
                <span className="sbs-sec-pill">+1 {game.unit.toUpperCase()} = 1 PT</span>
              </div>

              <div className="sbs-trigger-grid">
                <button
                  type="button"
                  className="sbs-trigger-btn p1"
                  onClick={() => handleIncrement('player1')}
                  disabled={triggersDisabled}
                >
                  +1 {game.unit} P1
                </button>
                <button
                  type="button"
                  className="sbs-trigger-btn p2"
                  onClick={() => handleIncrement('player2')}
                  disabled={triggersDisabled}
                >
                  +1 {game.unit} P2
                </button>
              </div>

              <div className="sbs-placement-row">
                {placementMode ? (
                  <>
                    <label className="sbs-placement-field" htmlFor="sbs-p1-placement">
                      <span>P1 PLACEMENT</span>
                      <div className="select-wrap">
                        <select
                          id="sbs-p1-placement"
                          className="field-input field-select sbs-mini-select"
                          value={placement1}
                          onChange={(event) => {
                            setPlacement1(event.target.value);
                            setPlacementError('');
                          }}
                          disabled={triggersDisabled}
                        >
                          {placementOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </label>
                    <label className="sbs-placement-field" htmlFor="sbs-p2-placement">
                      <span>P2 PLACEMENT</span>
                      <div className="select-wrap">
                        <select
                          id="sbs-p2-placement"
                          className="field-input field-select sbs-mini-select"
                          value={placement2}
                          onChange={(event) => {
                            setPlacement2(event.target.value);
                            setPlacementError('');
                          }}
                          disabled={triggersDisabled}
                        >
                          {placementOptions.map((option) => (
                            <option key={option.value} value={option.value}>
                              {option.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </label>
                  </>
                ) : (
                  <span className="sbs-placement-note">
                    {game.supportsBattleRoyale
                      ? 'Placement scoring is a sandbox mode for Battle Royale titles. Choose the “Kills + Placement Points” win condition to use it.'
                      : 'Placement scoring is available only for Battle Royale titles, so it is off for this format card.'}
                  </span>
                )}
                <button
                  type="button"
                  className="sbs-trigger-btn sbs-set-placement-btn"
                  onClick={handleSetPlacement}
                  disabled={triggersDisabled || !placementMode}
                  title={
                    placementMode
                      ? 'Apply both placements and settle the highest total'
                      : game.supportsBattleRoyale
                        ? 'Choose the Kills + Placement Points win condition to use placement scoring'
                        : 'Placement scoring is available only for Battle Royale titles'
                  }
                >
                  Set Placement
                </button>
              </div>
              {placementError && (
                <p className="sbs-inline-error" role="alert">
                  <AlertTriangle size={13} aria-hidden="true" /> {placementError}
                </p>
              )}

              <div className="sbs-trigger-grid">
                <button
                  type="button"
                  className="sbs-trigger-btn is-win"
                  onClick={handleTriggerWin}
                  disabled={triggersDisabled}
                  title="Declare the current leader, or arm sudden death when tied"
                >
                  <Sparkles size={14} aria-hidden="true" /> Trigger Win
                </button>
              </div>
              <p className="sbs-trigger-note">
                {triggersDisabled
                  ? blockReason
                  : `Buttons follow the selected game’s scoring unit (${game.unit}). ${
                      mode === 'real'
                        ? 'Real HUD Read applies the real kills read from each VOD when the replay runs; the manual buttons still work for testing.'
                        : 'Embed mode adds score only when you press a manual button.'
                    }`}
              </p>
            </section>

            <section className="sbs-section" aria-labelledby="sbs-endpoint-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">REAL AI ENDPOINT TESTER</span>
                  <h3 id="sbs-endpoint-title">Send Active Stream &amp; Timestamp</h3>
                </div>
                <span className="sbs-sec-pill">POST · JSON</span>
              </div>

              <div className="adm-field">
                <label className="field-label" htmlFor="sbs-endpoint-url">
                  API / WEBHOOK URL (OPTIONAL)
                </label>
                <input
                  id="sbs-endpoint-url"
                  className={`field-input ${endpointInputError ? 'sbs-input-bad' : ''}`}
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://your-vision-api.example/frame or /clip-review"
                  value={endpointUrl}
                  onChange={(event) => {
                    setEndpointUrl(event.target.value);
                    setEndpointInputError('');
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void handleSendEndpoint();
                    }
                  }}
                  aria-invalid={Boolean(endpointInputError)}
                  aria-describedby="sbs-endpoint-hint"
                />
                {endpointInputError ? (
                  <span className="sbs-field-hint is-bad" role="alert">
                    <AlertTriangle size={12} aria-hidden="true" /> {endpointInputError}
                  </span>
                ) : (
                  <span id="sbs-endpoint-hint" className="sbs-field-hint">
                    POSTs JSON with both active Twitch URLs, source types, gamertags, synced timestamp in seconds, live
                    scores, rules and entry fee math. Relative paths use this site’s origin; full URLs need
                    CORS enabled on your backend.
                  </span>
                )}
              </div>

              <button
                type="button"
                className="btn btn-primary sbs-send-btn"
                onClick={() => void handleSendEndpoint()}
                disabled={endpointSending}
              >
                {endpointSending ? (
                  <>
                    <Loader2 size={15} className="spin" aria-hidden="true" /> Sending to AI endpoint…
                  </>
                ) : (
                  <>
                    <Send size={15} aria-hidden="true" /> Send Active Stream &amp; Timestamp to AI Endpoint
                  </>
                )}
              </button>

              <details className="sbs-payload-details">
                <summary>View request JSON payload</summary>
                <pre className="sbs-json">{requestPayloadText}</pre>
              </details>

              {endpointResult ? (
                <div className={`sbs-response ${endpointResult.ok ? 'is-ok' : 'is-bad'}`}>
                  <div className="sbs-response-meta">
                    <span className={`sbs-http-pill ${endpointResult.ok ? 'ok' : 'bad'}`}>
                      {endpointResult.status !== null
                        ? `HTTP ${endpointResult.status}${endpointResult.statusText ? ` ${endpointResult.statusText}` : ''}`
                        : 'REQUEST FAILED'}
                    </span>
                    <span className="sbs-response-ms">{endpointResult.ms} ms</span>
                    {endpointResult.contentType && (
                      <span className="sbs-response-type">{endpointResult.contentType.split(';')[0]}</span>
                    )}
                    <code className="sbs-response-url" title={endpointResult.url}>
                      {endpointResult.url}
                    </code>
                  </div>
                  {endpointResult.error ? (
                    <div className="sbs-response-error">
                      <AlertTriangle size={14} aria-hidden="true" />
                      <div>
                        <strong>No response body received</strong>
                        <span>
                          {endpointResult.error} Check the URL, CORS settings, or mixed-content rules (an HTTPS page
                          cannot POST to HTTP).
                        </span>
                      </div>
                    </div>
                  ) : (
                    <>
                      <span className="sbs-response-label">RAW JSON RESPONSE</span>
                      <pre className="sbs-json" aria-live="polite">
                        {endpointResult.body}
                      </pre>
                    </>
                  )}
                </div>
              ) : !endpointSending ? (
                <div className="sbs-response-empty">
                  No endpoint call yet. Enter your Python / Supabase vision scorer URL and send a probe to inspect its raw
                  JSON response here.
                </div>
              ) : null}
            </section>

            <section className="sbs-section" aria-labelledby="sbs-log-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">TIMESTAMPED EVENT LOG</span>
                  <h3 id="sbs-log-title">Event Audit Log</h3>
                </div>
                <span className="sbs-log-count">
                  {logs.length} {logs.length === 1 ? 'entry' : 'entries'} · newest first
                </span>
              </div>

              <div className="sbs-log" role="log" aria-label="Sandbox event audit log">
                {logs.length === 0 ? (
                  <div className="sbs-log-empty">
                    No events yet. Press <strong>Sync &amp; Start Both Videos</strong> or trigger a manual event to begin
                    the audit trail.
                  </div>
                ) : (
                  <ol className="sbs-log-list">
                    {logs.map((entry: SandboxAuditEntry) => (
                      <li key={entry.id} className={`sbs-log-row kind-${entry.kind}`}>
                        <div className="sbs-log-meta">
                          <time dateTime={new Date(entry.at).toISOString()} title={new Date(entry.at).toLocaleString()}>
                            {formatLogTime(entry.at)}
                          </time>
                          <span>T+{entry.clockSeconds}s</span>
                        </div>
                        <div className="sbs-log-body">
                          <div className="sbs-log-head">
                            <span className={`sbs-log-kind kind-${entry.kind}`}>{LOG_KIND_LABEL[entry.kind]}</span>
                            <strong>{entry.title}</strong>
                          </div>
                          {entry.detail && <p>{entry.detail}</p>}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </div>
            </section>
          </div>
        </Panel>
      </div>
      </>
      )}

      <p className="sbs-page-foot">
        <FlaskConical size={13} aria-hidden="true" /> AI Stream Sandbox · read-only test layer. Nothing on this tab
        writes wallets, matches, escrow, disputes or prize payments. Real HUD Read (Black Ops 6 Gun Game only, POV row,
        2-second HUD samples, VODs up to 20 minutes) uses the free local AI reader (<code>/clip-review/sandbox-scan</code>,
        no API key) to read each Twitch VOD once on demand, then replays the real POV kills on the sandbox clock within a
        few seconds; the Twitch embed can sit a few seconds behind that clock. With two recorded VODs, the clock and the
        real HUD replay stop at the shorter VOD's end (length read from Twitch). The Real AI Vision Worker mode opens two
        ephemeral <code>sandbox: true</code> sessions on the Python worker (<code>POST /vision/sessions</code>, proxied
        from <code>/vision</code> to <code>http://127.0.0.1:8000</code>) for live Twitch channels or recorded VODs and
        shows real OCR confidences, full-frame bounding boxes, live integrity checks, H2H + Tournament rule simulations
        and an interactive tie-breaker simulator with zero wallet or escrow impact. Run the worker locally with:{' '}
        <code>{VISION_START_COMMAND}</code>.
      </p>
    </div>
  );
}
