import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Radio,
  ScanLine,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { money } from '../lib/format';
import { parseTwitchSource, twitchSourceLabel, type TwitchSource } from '../lib/twitch';
import type { SandboxAuditEntry, SandboxLogKind } from '../lib/streamSandbox';
import {
  VISION_START_COMMAND,
  createVisionSandboxSession,
  fetchVisionFrame,
  fetchVisionSession,
  saveSandboxFrameForMapper,
  simulateVisionTieBreak,
  stopVisionSession,
  type VisionFrameSnapshot,
  type VisionOcrBox,
  type VisionSessionSnapshot,
  type VisionTieBreakKind,
  type VisionTieBreakResult,
} from '../lib/visionWorker';
import { Panel, StatusPill } from './AdminUi';

type LaneKey = 'player1' | 'player2';
type LaneStatus = 'idle' | 'starting' | 'running' | 'paused' | 'error' | 'stopped';

interface LaneState {
  slot: LaneKey;
  number: 1 | 2;
  status: LaneStatus;
  sessionId: string | null;
  error: string | null;
  snapshot: VisionSessionSnapshot | null;
  frame: VisionFrameSnapshot | null;
}

export interface VisionSandboxInspectorProps {
  gameId: string;
  gameName: string;
  primaryLabel: string;
  formatLabel: string;
  winConditionLabel: string;
  tieKind: VisionTieBreakKind;
  p1Link: string;
  p2Link: string;
  tag1: string;
  tag2: string;
  payout: {
    feePct: number;
    totalPot: number;
    feeAmount: number;
    netWinnerPayout: number;
    sideStake: number;
    isTeam: boolean;
    perTeammatePayout: number;
  };
  logs: SandboxAuditEntry[];
  onAudit: (kind: SandboxLogKind, title: string, detail: string) => void;
}

export interface VisionSandboxHandle {
  start: () => void;
  stop: () => void;
  reset: () => void;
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

const STATUS_FIELD_CANDIDATES: Record<string, string[]> = {
  kills: ['kills'],
  kill: ['kills'],
  damage: ['damage', 'total_damage', 'total_damage_dealt'],
  assists: ['assists'],
  objectives: ['objectives', 'contracts'],
  contracts: ['objectives', 'contracts'],
  points: ['points', 'score'],
  score: ['points', 'score'],
  rounds: ['rounds'],
  rank: ['rank', 'placement'],
  placement: ['placement', 'rank'],
};

function candidateKeys(label: string): string[] {
  const lower = label.trim().toLowerCase();
  const direct = STATUS_FIELD_CANDIDATES[lower];
  if (direct) return direct;
  for (const [key, fields] of Object.entries(STATUS_FIELD_CANDIDATES)) {
    if (lower.includes(key)) return fields;
  }
  return ['kills', 'points', 'score', 'rounds', 'damage'];
}

function statNumber(source: unknown, keys: string[]): number | null {
  if (!source || typeof source !== 'object') return null;
  const record = source as Record<string, unknown>;
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  }
  return null;
}

function laneStat(lane: LaneState, keys: string[]): number | null {
  const stats = lane.frame?.stats ?? lane.snapshot?.stats ?? null;
  const fromStats = statNumber(stats, keys);
  if (fromStats !== null) return fromStats;
  const finalResult = lane.frame?.final_result ?? lane.snapshot?.final_result ?? null;
  if (finalResult && typeof finalResult === 'object') {
    const nested = (finalResult as { stats?: unknown }).stats;
    const fromFinal = statNumber(nested, keys);
    if (fromFinal !== null) return fromFinal;
  }
  return null;
}

function laneConfidences(lane: LaneState): Record<string, number> {
  return lane.frame?.confidences ?? lane.snapshot?.last_confidences ?? {};
}

function laneBoxes(lane: LaneState): VisionOcrBox[] {
  return lane.frame?.boxes?.length ? lane.frame.boxes : lane.snapshot?.last_boxes ?? [];
}

function lanePrimaryConfidence(lane: LaneState, keys: string[]): number | null {
  const conf = laneConfidences(lane);
  for (const key of keys) {
    const value = conf[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  const first = Object.values(conf).find((value) => typeof value === 'number' && Number.isFinite(value));
  return typeof first === 'number' ? first : null;
}

function pct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
}

function formatLogTime(at: number): string {
  return new Date(at).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function initialLane(slot: LaneKey): LaneState {
  return {
    slot,
    number: slot === 'player1' ? 1 : 2,
    status: 'idle',
    sessionId: null,
    error: null,
    snapshot: null,
    frame: null,
  };
}

function initialLanes(): Record<LaneKey, LaneState> {
  return { player1: initialLane('player1'), player2: initialLane('player2') };
}

interface SessionRequestSpec {
  slot: LaneKey;
  number: 1 | 2;
  gameId: string;
  gamertag: string;
  twitchLogin: string;
  vodUrl?: string;
}

function buildSessionRequest(
  slot: LaneKey,
  link: string,
  tag: string,
  gameId: string,
): { spec?: SessionRequestSpec; source?: TwitchSource; error?: string } {
  const number = slot === 'player1' ? 1 : 2;
  const source = parseTwitchSource(link);
  if (!source) {
    return { error: `Player ${number}: enter a valid Twitch live channel or recorded VOD link.` };
  }
  if (source.kind === 'clip') {
    return {
      source,
      error: `Player ${number}: Twitch clips are not supported by the AI Vision Worker — use a live channel or a recorded VOD link (twitch.tv/videos/...).`,
    };
  }
  const gamertag = tag.trim();
  if (!gamertag) return { source, error: `Player ${number}: in-game gamertag is required.` };
  if (source.kind === 'vod') {
    return {
      source,
      spec: { slot, number, gameId, gamertag, twitchLogin: 'vod', vodUrl: source.url },
    };
  }
  return {
    source,
    spec: { slot, number, gameId, gamertag, twitchLogin: source.channel },
  };
}

function FrameOverlay({
  lane,
  tag,
  source,
}: {
  lane: LaneState;
  tag: string;
  source: TwitchSource | null;
}) {
  const frame = lane.frame;
  const boxes = laneBoxes(lane);
  const label = tag.trim() || `Player ${lane.number}`;
  const capture = frame?.capture ?? lane.snapshot?.capture ?? null;
  const gameState = frame?.game_state ?? lane.snapshot?.game_state ?? 'WAITING';
  const framesIngested =
    lane.snapshot?.integrity?.frames_ingested ??
    lane.snapshot?.counters?.frames_ingested ??
    (frame ? 0 : 0);
  const statusTone =
    lane.status === 'error' ? 'crimson' : lane.status === 'running' ? 'cyan' : lane.status === 'paused' ? 'amber' : 'cyan';
  return (
    <div className={`vsb-lane-card ${lane.status === 'error' ? 'is-error' : ''}`}>
      <header className="vsb-lane-head">
        <span className={`watch-stage-p ${lane.slot === 'player1' ? 'p1' : 'p2'}`}>P{lane.number}</span>
        <div className="vsb-lane-who">
          <strong>{label}</strong>
          <em>
            {source ? twitchSourceLabel(source) : 'NO SOURCE'} · Worker session {lane.sessionId ?? 'not started'}
          </em>
        </div>
        <StatusPill tone={statusTone}>
          {lane.status === 'running'
            ? 'WORKER LIVE'
            : lane.status === 'starting'
              ? 'STARTING'
              : lane.status === 'paused'
                ? 'PAUSED'
                : lane.status === 'error'
                  ? 'ERROR'
                  : 'IDLE'}
        </StatusPill>
      </header>

      <div className="vsb-frame">
        {frame?.has_frame && frame.image_data_url ? (
          <>
            <img
              className="vsb-frame-img"
              src={frame.image_data_url}
              alt={`AI Vision Worker frame for ${label} (${lane.sessionId ?? 'sandbox'})`}
            />
            <svg
              className="vsb-box-overlay"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              role="img"
              aria-label={`${boxes.length} real OCR bounding boxes from the AI Vision Worker`}
            >
              {boxes.map((box, index) => (
                <rect
                  key={`${box.roi_id}-${index}-${box.text.slice(0, 8)}`}
                  x={box.x_pct}
                  y={box.y_pct}
                  width={Math.max(0.1, box.w_pct)}
                  height={Math.max(0.1, box.h_pct)}
                  className={`vsb-box ${box.gamertag_match ? 'is-tag' : ''}`}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            </svg>
            <span className="vsb-frame-tag">
              <ScanLine size={12} aria-hidden="true" /> REAL WORKER FRAME · {frame.width}×{frame.height} · {boxes.length}{' '}
              OCR boxes
            </span>
          </>
        ) : (
          <div className="vsb-frame-empty">
            {lane.status === 'starting' ? (
              <>
                <Loader2 size={22} className="spin" aria-hidden="true" />
                <strong>Opening ephemeral sandbox session…</strong>
                <span>POST /vision/sessions with sandbox: true — no settlement, wallet or escrow writes.</span>
              </>
            ) : lane.status === 'error' ? (
              <>
                <AlertTriangle size={22} aria-hidden="true" />
                <strong>Worker session failed</strong>
                <span>{lane.error ?? 'Check the AI Vision Worker and try again.'}</span>
              </>
            ) : lane.status === 'running' ? (
              <>
                <Loader2 size={22} className="spin" aria-hidden="true" />
                <strong>Waiting for the first worker frame…</strong>
                <span>
                  Auto-capture resolves the Twitch {source?.kind === 'vod' ? 'VOD' : 'live channel'} and reads real OCR
                  boxes, confidences and integrity checks.
                </span>
              </>
            ) : lane.status === 'paused' ? (
              <>
                <Radio size={22} aria-hidden="true" />
                <strong>Paused · worker session stopped</strong>
                <span>Press Resume to start a new ephemeral sandbox session. No funds or settlements were touched.</span>
              </>
            ) : (
              <>
                <ScanLine size={22} aria-hidden="true" />
                <strong>Real AI Vision Worker preview is idle</strong>
                <span>
                  Press <em>Sync &amp; Start Both Videos</em> to open two ephemeral worker sessions for Player 1 and
                  Player 2.
                </span>
              </>
            )}
          </div>
        )}
        <span className="vsb-frame-state">{gameState}</span>
      </div>

      <div className="vsb-lane-meta">
        <span className={`vsb-chip ${capture?.running ? 'is-live' : capture?.complete ? 'is-done' : ''}`}>
          <Radio size={11} aria-hidden="true" />{' '}
          {capture?.running
            ? `CAPTURING${capture.mode === 'vod' ? ' VOD' : ' LIVE'}`
            : capture?.complete
              ? 'VOD CAPTURE COMPLETE'
              : lane.status === 'running'
                ? 'WAITING FOR CAPTURE'
                : 'CAPTURE IDLE'}
        </span>
        <span className="vsb-chip">FRAMES {framesIngested}</span>
        {capture?.error && (
          <span className="vsb-chip is-bad">
            <AlertTriangle size={11} aria-hidden="true" /> {capture.error}
          </span>
        )}
      </div>
      {lane.error && lane.status !== 'error' && (
        <p className="vsb-inline-warn" role="status">
          <AlertTriangle size={12} aria-hidden="true" /> {lane.error}
        </p>
      )}
    </div>
  );
}

export const VisionSandboxInspector = forwardRef<VisionSandboxHandle, VisionSandboxInspectorProps>(
  function VisionSandboxInspector(props, ref) {
    const {
      gameId,
      gameName,
      primaryLabel,
      formatLabel,
      winConditionLabel,
      tieKind,
      p1Link,
      p2Link,
      tag1,
      tag2,
      payout,
      logs,
      onAudit,
    } = props;

    const [lanes, setLanes] = useState<Record<LaneKey, LaneState>>(initialLanes);
    const [active, setActive] = useState(false);
    const [workerHealth, setWorkerHealth] = useState<string>('not checked');

    const runSeqRef = useRef(0);
    const sessionIdsRef = useRef<Record<LaneKey, string | null>>({ player1: null, player2: null });
    const pollBusyRef = useRef(false);
    const configRef = useRef({
      gameId,
      gameName,
      p1Link,
      p2Link,
      tag1,
      tag2,
      primaryLabel,
      formatLabel,
      winConditionLabel,
      tieKind,
      payout,
      onAudit,
    });
    configRef.current = {
      gameId,
      gameName,
      p1Link,
      p2Link,
      tag1,
      tag2,
      primaryLabel,
      formatLabel,
      winConditionLabel,
      tieKind,
      payout,
      onAudit,
    };
    const audit = useCallback((kind: SandboxLogKind, title: string, detail: string) => {
      configRef.current.onAudit(kind, title, detail);
    }, []);

    /* ------------------------- Tie-breaker simulator ------------------------ */
    const [simP1, setSimP1] = useState('0');
    const [simP2, setSimP2] = useState('0');
    const [simD1, setSimD1] = useState('');
    const [simD2, setSimD2] = useState('');
    const [simConf, setSimConf] = useState('');
    const [simDmgConf, setSimDmgConf] = useState('');
    const [simResult, setSimResult] = useState<VisionTieBreakResult | null>(null);
    const simTouchedRef = useRef(false);

    const closeSessions = useCallback(() => {
      const ids = (Object.values(sessionIdsRef.current).filter(Boolean) as string[]).slice();
      sessionIdsRef.current = { player1: null, player2: null };
      ids.forEach((id) => {
        void stopVisionSession(id).catch(() => {
          // Session may already be closed; stopping is best-effort and never blocks UI.
        });
      });
    }, []);

    const stop = useCallback(() => {
      runSeqRef.current += 1;
      setActive(false);
      closeSessions();
      setLanes((prev) => ({
        player1:
          prev.player1.status === 'running' || prev.player1.status === 'starting'
            ? { ...prev.player1, status: 'paused', sessionId: null }
            : prev.player1,
        player2:
          prev.player2.status === 'running' || prev.player2.status === 'starting'
            ? { ...prev.player2, status: 'paused', sessionId: null }
            : prev.player2,
      }));
      audit(
        'system',
        'Real AI Vision Worker paused · sessions closed',
        'Ephemeral sandbox sessions were stopped (DELETE /vision/sessions/{id}). No settlement, wallet or escrow write happened.',
      );
    }, [audit, closeSessions]);

    const reset = useCallback(() => {
      runSeqRef.current += 1;
      setActive(false);
      closeSessions();
      setLanes(initialLanes());
      setWorkerHealth('not checked');
      simTouchedRef.current = false;
      setSimResult(null);
      audit('system', 'Real AI Vision Worker sandbox reset', 'Frames, OCR boxes, sessions and tie-break inputs were cleared.');
    }, [audit, closeSessions]);

    const start = useCallback(() => {
      const cfg = configRef.current;
      if (!cfg.tag1.trim() || !cfg.tag2.trim()) return;
      const seq = ++runSeqRef.current;
      closeSessions();
      setActive(true);
      setWorkerHealth('connecting…');
      simTouchedRef.current = false;
      setSimResult(null);
      setLanes({
        player1: { ...initialLane('player1'), status: 'starting' },
        player2: { ...initialLane('player2'), status: 'starting' },
      });
      audit(
        'system',
        'Real AI Vision Worker started · sandbox sessions',
        `Game ${cfg.gameName} (${cfg.gameId}) · ${cfg.formatLabel} · ${cfg.winConditionLabel} · tie-break ${cfg.tieKind}. POST /vision/sessions with sandbox: true, auto_capture: true. Zero wallet / escrow / settlement impact.`,
      );

      void (async () => {
        const attempts: Array<{ slot: LaneKey; spec?: SessionRequestSpec; error?: string }> = (
          [
            ['player1', cfg.p1Link, cfg.tag1],
            ['player2', cfg.p2Link, cfg.tag2],
          ] as Array<[LaneKey, string, string]>
        ).map(([slot, link, tag]) => {
          const built = buildSessionRequest(slot, link, tag, cfg.gameId);
          return { slot, spec: built.spec, error: built.error };
        });

        const opened = await Promise.all(
          attempts.map(async (attempt) => {
            if (!attempt.spec) {
              return { slot: attempt.slot, error: attempt.error ?? 'Invalid Twitch source.' };
            }
            const spec = attempt.spec;
            try {
              const snapshot = await createVisionSandboxSession({
                gameId: spec.gameId,
                playerSlot: spec.slot,
                gamertag: spec.gamertag,
                twitchLogin: spec.twitchLogin,
                vodUrl: spec.vodUrl ?? null,
                autoCapture: true,
              });
              if (seq !== runSeqRef.current) {
                void stopVisionSession(snapshot.session_id).catch(() => {});
                return { slot: spec.slot, error: null, snapshot: null };
              }
              sessionIdsRef.current[spec.slot] = snapshot.session_id;
              audit(
                'endpoint',
                `POST /vision/sessions → 201 · P${spec.number} ${spec.gamertag}`,
                `${snapshot.session_id} · game=${snapshot.game_id} · template=${snapshot.template_source} · sandbox=${String(snapshot.sandbox)} · settlement_id=${snapshot.settlement_id ?? 'null'} · capture ${spec.vodUrl ? `VOD ${spec.vodUrl}` : `live channel ${spec.twitchLogin}`}.`,
              );
              return { slot: spec.slot, error: null, snapshot };
            } catch (caught) {
              const message = caught instanceof Error ? caught.message : 'Could not open the AI Vision Worker session.';
              return { slot: spec.slot, error: message };
            }
          }),
        );
        if (seq !== runSeqRef.current) return;
        setLanes((prev) => {
          const next = { ...prev };
          for (const item of opened) {
            const lane = { ...next[item.slot] };
            if (item.error) {
              lane.status = 'error';
              lane.error = item.error;
            } else if (item.snapshot) {
              lane.status = 'running';
              lane.error = null;
              lane.sessionId = item.snapshot.session_id;
              lane.snapshot = item.snapshot;
            }
            next[item.slot] = lane;
          }
          return next;
        });
        const failures = opened.filter((item) => item.error);
        const successes = opened.filter((item) => item.snapshot);
        setWorkerHealth(
          successes.length > 0 ? (failures.length > 0 ? 'partial' : 'online') : failures.length > 0 ? 'offline' : 'not checked',
        );
        for (const failure of failures) {
          audit('endpoint', `Worker session failed · ${failure.slot === 'player1' ? 'Player 1' : 'Player 2'}`, failure.error ?? 'Unknown error.');
        }
        if (successes.length === 0) setActive(false);
      })();
    }, [audit, closeSessions]);

    useImperativeHandle(ref, () => ({ start, stop, reset }), [start, stop, reset]);

    /* ------------------------------- Polling -------------------------------- */
    useEffect(() => {
      if (!active) return undefined;
      let cancelled = false;
      const poll = async () => {
        if (pollBusyRef.current) return;
        pollBusyRef.current = true;
        const seq = runSeqRef.current;
        const ids = { ...sessionIdsRef.current };
        try {
          await Promise.all(
            (['player1', 'player2'] as LaneKey[]).map(async (slot) => {
              const id = ids[slot];
              if (!id) return;
              try {
                const [snapshot, frame] = await Promise.all([fetchVisionSession(id), fetchVisionFrame(id)]);
                if (cancelled || seq !== runSeqRef.current) return;
                setLanes((prev) => ({
                  ...prev,
                  [slot]: { ...prev[slot], status: 'running', sessionId: id, snapshot, frame, error: null },
                }));
                setWorkerHealth('online');
                if (slot === 'player1' && frame.has_frame && frame.image_data_url) {
                  const cfg = configRef.current;
                  saveSandboxFrameForMapper({
                    imageDataUrl: frame.image_data_url,
                    width: frame.width,
                    height: frame.height,
                    gameId: cfg.gameId,
                    gameLabel: cfg.gameName,
                    tag: cfg.tag1.trim() || 'Player 1',
                    at: Date.now(),
                  });
                }
              } catch (caught) {
                if (cancelled || seq !== runSeqRef.current) return;
                const message = caught instanceof Error ? caught.message : 'Vision Worker poll failed.';
                setLanes((prev) => ({ ...prev, [slot]: { ...prev[slot], error: message } }));
                setWorkerHealth('offline');
              }
            }),
          );
        } finally {
          pollBusyRef.current = false;
        }
      };
      void poll();
      const timer = window.setInterval(() => {
        void poll();
      }, 1500);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    }, [active]);

    // Unmount cleanup: always stop any remaining worker sessions.
    useEffect(
      () => () => {
        runSeqRef.current += 1;
        closeSessions();
      },
      [closeSessions],
    );

    /* --------------------------- Derived OCR data --------------------------- */
    const lane1 = lanes.player1;
    const lane2 = lanes.player2;
    const primaryKeys = useMemo(() => candidateKeys(primaryLabel), [primaryLabel]);
    const damageKeys = useMemo(() => ['damage', 'total_damage', 'total_damage_dealt'], []);

    const primary1 = laneStat(lane1, primaryKeys);
    const primary2 = laneStat(lane2, primaryKeys);
    const damage1 = laneStat(lane1, damageKeys);
    const damage2 = laneStat(lane2, damageKeys);
    const primaryConf1 = lanePrimaryConfidence(lane1, primaryKeys);
    const primaryConf2 = lanePrimaryConfidence(lane2, primaryKeys);
    const damageConf1 = lanePrimaryConfidence(lane1, damageKeys);
    const damageConf2 = lanePrimaryConfidence(lane2, damageKeys);
    const primaryConf = primaryConf1 !== null && primaryConf2 !== null ? Math.min(primaryConf1, primaryConf2) : primaryConf1 ?? primaryConf2;
    const damageConf = damageConf1 !== null && damageConf2 !== null ? Math.min(damageConf1, damageConf2) : damageConf1 ?? damageConf2;
    const boxes1 = laneBoxes(lane1);
    const boxes2 = laneBoxes(lane2);
    const hasAnySnapshot = Boolean(lane1.snapshot || lane2.snapshot || lane1.frame || lane2.frame);
    const hasOcrValues = primary1 !== null || primary2 !== null || boxes1.length > 0 || boxes2.length > 0;

    // Prefill the interactive tie-break simulator from real OCR readings until the user edits it.
    useEffect(() => {
      if (simTouchedRef.current) return;
      setSimP1(String(primary1 ?? 0));
      setSimP2(String(primary2 ?? 0));
      setSimD1(damage1 !== null ? String(damage1) : '');
      setSimD2(damage2 !== null ? String(damage2) : '');
      setSimConf(primaryConf !== null ? String(Math.round(primaryConf * 100)) : '');
      setSimDmgConf(damageConf !== null ? String(Math.round(damageConf * 100)) : '');
    }, [primary1, primary2, damage1, damage2, primaryConf, damageConf]);

    const settlementSim = useMemo(
      () =>
        simulateVisionTieBreak({
          tieKind,
          primary1: primary1 ?? 0,
          primary2: primary2 ?? 0,
          damage1,
          damage2,
          aiConfidence: primaryConf,
          damageConfidence: damageConf,
        }),
      [tieKind, primary1, primary2, damage1, damage2, primaryConf, damageConf],
    );

    const handleSimulate = () => {
      simTouchedRef.current = true;
      const parseOptional = (raw: string): number | null => {
        if (raw.trim() === '') return null;
        const value = Number(raw);
        return Number.isFinite(value) ? value : null;
      };
      const confValue = parseOptional(simConf);
      const dmgConfValue = parseOptional(simDmgConf);
      const result = simulateVisionTieBreak({
        tieKind,
        primary1: Number(simP1) || 0,
        primary2: Number(simP2) || 0,
        damage1: parseOptional(simD1),
        damage2: parseOptional(simD2),
        aiConfidence: confValue === null ? null : confValue / 100,
        damageConfidence: dmgConfValue === null ? null : dmgConfValue / 100,
      });
      setSimResult(result);
      audit('calc', `Tie-breaker simulation · ${result.headline}`, result.detail);
    };

    const source1 = useMemo(() => parseTwitchSource(p1Link), [p1Link]);
    const source2 = useMemo(() => parseTwitchSource(p2Link), [p2Link]);

    const sandboxSafe = useMemo(() => {
      const snaps = [lane1.snapshot, lane2.snapshot].filter(Boolean) as VisionSessionSnapshot[];
      if (snaps.length === 0) return true;
      return snaps.every((snap) => snap.sandbox === true && snap.settlement_id === null);
    }, [lane1.snapshot, lane2.snapshot]);

    const workerUpdates = useMemo(() => {
      const rows: Array<{ lane: 'P1' | 'P2'; key: string; text: string; at: number | null }> = [];
      (['player1', 'player2'] as LaneKey[]).forEach((slot) => {
        const snapshot = lanes[slot].snapshot;
        if (!snapshot) return;
        snapshot.recent_updates.forEach((update, index) => {
          const record = update as Record<string, unknown>;
          const scope = typeof record.scope === 'string' ? record.scope : 'live';
          const field = typeof record.field === 'string' ? record.field : 'value';
          const value = record.value;
          const at = typeof record.at === 'number' ? record.at : null;
          rows.push({
            lane: slot === 'player1' ? 'P1' : 'P2',
            key: `${slot}-${index}-${field}-${String(value)}`,
            text: `${scope}.${field} = ${typeof value === 'object' ? JSON.stringify(value) : String(value ?? '—')}`,
            at,
          });
        });
      });
      return rows.sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 12);
    }, [lanes]);

    const workerSignals = useMemo(() => {
      const rows: Array<{ lane: 'P1' | 'P2'; key: string; text: string; severity: string }> = [];
      (['player1', 'player2'] as LaneKey[]).forEach((slot) => {
        const snapshot = lanes[slot].snapshot;
        if (!snapshot) return;
        snapshot.signals.forEach((signal, index) => {
          const record = signal as Record<string, unknown>;
          const detail = typeof record.detail === 'string' ? record.detail : String(record.signal_type ?? 'signal');
          rows.push({
            lane: slot === 'player1' ? 'P1' : 'P2',
            key: `${slot}-sig-${index}-${detail.slice(0, 10)}`,
            text: detail,
            severity: typeof record.severity === 'string' ? record.severity : 'medium',
          });
        });
      });
      return rows.slice(0, 8);
    }, [lanes]);

    const statusPill: { tone: 'cyan' | 'emerald' | 'amber' | 'crimson'; label: string } = !active && !hasAnySnapshot
      ? { tone: 'cyan', label: 'IDLE · REAL WORKER READY' }
      : !active && lanes.player1.status === 'paused'
        ? { tone: 'amber', label: 'PAUSED · SESSIONS CLOSED' }
        : !active && (lanes.player1.status === 'error' || lanes.player2.status === 'error')
          ? { tone: 'crimson', label: 'WORKER OFFLINE / ERROR' }
          : lanes.player1.snapshot?.capture?.complete && lanes.player2.snapshot?.capture?.complete
            ? { tone: 'emerald', label: 'VOD CAPTURE COMPLETE · REAL OCR' }
            : { tone: 'cyan', label: 'RUNNING · REAL AI VISION WORKER' };

    const totalBoxes = boxes1.length + boxes2.length;
    const offlineHint = workerHealth === 'offline' || lanes.player1.status === 'error' || lanes.player2.status === 'error';

    return (
      <div className="sbs-workspace vsb-workspace">
        <section className="glass-panel sbs-preview-shell vsb-preview-shell" aria-label="Real AI Vision Worker preview">
          <header className="sbs-preview-head">
            <div>
              <span className="eyebrow">REAL AI VISION WORKER · STACKED DUAL PREVIEW</span>
              <h2>Live Worker Frames + Real OCR Box Overlay</h2>
              <p>
                Two ephemeral <code>sandbox: true</code> sessions on the Python AI Vision Worker read live Twitch
                channels or recorded VODs for {gameName}. Bounding boxes, confidence scores and integrity checks below
                are real worker output. Nothing here opens a settlement or touches wallets, escrow or matches.
              </p>
            </div>
            <div className="sbs-preview-head-side">
              <StatusPill tone={statusPill.tone}>{statusPill.label}</StatusPill>
              <span className="sbs-clock-chip">
                <Activity size={13} aria-hidden="true" /> {totalBoxes} OCR boxes
              </span>
            </div>
          </header>

          <div className="vsb-guarantee-row">
            <span className={`vsb-guarantee ${sandboxSafe ? 'is-ok' : 'is-bad'}`}>
              <ShieldCheck size={13} aria-hidden="true" /> ZERO WALLET / ESCROW IMPACT · settlement_id{' '}
              {hasAnySnapshot ? (sandboxSafe ? 'null (sandbox)' : 'unexpected — check session') : 'not opened'}
            </span>
            <span className="vsb-guarantee">
              <Radio size={13} aria-hidden="true" /> Worker: {workerHealth} · P1 + P2 polled from GET
              /vision/sessions/{'{id}'} + /frame
            </span>
          </div>

          <div className="vsb-lanes">
            <FrameOverlay lane={lane1} tag={tag1} source={source1} />
            <FrameOverlay lane={lane2} tag={tag2} source={source2} />
          </div>

          {offlineHint && (
            <div className="sbs-callout is-warn vsb-offline-callout" role="alert">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong>AI Vision Worker not reachable at /vision</strong>
                <span>
                  Start the Python worker locally so the Vite proxy can reach it: <code>{VISION_START_COMMAND}</code>.
                  Then press Reset &amp; Clear and Sync &amp; Start Both Videos again.
                </span>
              </div>
            </div>
          )}
        </section>

        <Panel
          eyebrow="LIVE AUDIT · REAL AI VISION WORKER"
          title="AI Logic & Math Inspector"
          subtitle="Real OCR confidence scores, cropped bounding boxes, H2H + Tournament rule simulations, interactive tie-breaker tests, live integrity checks and the timestamped event audit log."
          actions={
            <StatusPill tone={sandboxSafe ? 'emerald' : 'amber'}>
              {sandboxSafe ? 'SANDBOX · NO FUNDS' : 'CHECK SESSION'}
            </StatusPill>
          }
          className="sbs-inspector-panel vsb-inspector-panel"
        >
          <div className="sbs-inspector">
            <div className="sbs-insp-stats">
              <div className="sbs-insp-stat">
                <span>RULESET</span>
                <strong>{primaryLabel}</strong>
                <em>
                  {formatLabel} · {winConditionLabel}
                </em>
              </div>
              <div className="sbs-insp-stat">
                <span>TIE-BREAKER</span>
                <strong>{tieKind === 'battle_damage' ? 'DAMAGE' : tieKind === 'sports' ? 'REPLAY' : 'SUDDEN DEATH'}</strong>
                <em>
                  {tieKind === 'battle_damage'
                    ? 'Higher Total Match Damage wins'
                    : tieKind === 'sports'
                      ? 'Tied primary arms OVERTIME_REPLAY'
                      : 'Next verified score wins'}
                </em>
              </div>
              <div className="sbs-insp-stat">
                <span>SETTLEMENT WRITES</span>
                <strong>0</strong>
                <em>Sandbox sessions never call open_settlement</em>
              </div>
            </div>

            <section className="sbs-section" aria-labelledby="vsb-ocr-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">REAL OCR CONFIDENCE + CROPPED BOXES</span>
                  <h3 id="vsb-ocr-title">Vision Worker Readings</h3>
                </div>
                <span className="sbs-sec-pill">
                  {totalBoxes} boxes · {hasOcrValues ? 'live worker data' : 'waiting for frames'}
                </span>
              </div>

              <div className="vsb-ocr-grid">
                {([lane1, lane2] as LaneState[]).map((lane) => {
                  const confs = laneConfidences(lane);
                  const entries = Object.entries(confs).sort((a, b) => b[1] - a[1]);
                  const boxes = laneBoxes(lane);
                  const snapshot = lane.snapshot;
                  return (
                    <div key={lane.slot} className="vsb-ocr-card">
                      <header className="vsb-ocr-head">
                        <span className={`watch-stage-p ${lane.slot === 'player1' ? 'p1' : 'p2'}`}>P{lane.number}</span>
                        <strong>{lane.slot === 'player1' ? tag1.trim() || 'Player 1' : tag2.trim() || 'Player 2'}</strong>
                        <span className="vsb-ocr-source">
                          {snapshot ? `${snapshot.template_source} template · ${snapshot.game_state}` : 'no session'}
                        </span>
                      </header>
                      {entries.length === 0 ? (
                        <p className="sbs-formula-subnote">
                          No OCR confidences yet. The worker reports them on the next sampled frame.
                        </p>
                      ) : (
                        <div className="vsb-conf-list">
                          {entries.map(([field, conf]) => (
                            <div key={field} className="vsb-conf-row">
                              <span className="vsb-conf-name">{field}</span>
                              <div className="vsb-conf-bar" aria-hidden="true">
                                <i style={{ width: `${Math.round(Math.min(1, Math.max(0, conf)) * 100)}%` }} />
                              </div>
                              <strong>{pct(conf)}</strong>
                            </div>
                          ))}
                        </div>
                      )}
                      {boxes.length === 0 ? (
                        <p className="sbs-formula-subnote">No OCR boxes yet on this lane.</p>
                      ) : (
                        <ul className="vsb-box-list">
                          {boxes.slice(0, 10).map((box, index) => (
                            <li
                              key={`${lane.slot}-box-${index}-${box.roi_id}`}
                              className={box.gamertag_match ? 'is-tag' : ''}
                            >
                              <span className="vsb-box-text">“{box.text}”</span>
                              <code>{box.roi_id}</code>
                              <span className="vsb-box-conf">{pct(box.confidence)}</span>
                              <em>
                                x {Math.round(box.x_pct)}% · y {Math.round(box.y_pct)}% · w {Math.round(box.w_pct)}% · h{' '}
                                {Math.round(box.h_pct)}%
                              </em>
                              {box.gamertag_match && <span className="vsb-tag-badge">GAMERTAG ROW</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
              <p className="sbs-formula-subnote">
                Bounding boxes are drawn with normalized full-frame coordinates from the worker JPEG frame. Orange boxes
                match the entered gamertag (row lock highlight); cyan boxes are other detected OCR text.
              </p>
            </section>

            <section className="sbs-section" aria-labelledby="vsb-settle-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">H2H + BRACKET TOURNAMENT SIMULATION</span>
                  <h3 id="vsb-settle-title">Rule Settlement Preview (Sandbox Only)</h3>
                </div>
                <span className="sbs-sec-pill">ZERO WALLET / ESCROW IMPACT</span>
              </div>

              {!hasOcrValues ? (
                <p className="sbs-formula-subnote">
                  Start the worker sessions to read real OCR values. The settlement preview then applies the H2H and
                  Tournament rules to the live readings without writing anything.
                </p>
              ) : (
                <div className="vsb-sim-grid">
                  <div className="vsb-sim-card">
                    <span className="eyebrow">H2H MATCHUP</span>
                    <h4>
                      {tag1.trim() || 'Player 1'} {primary1 ?? '—'} – {primary2 ?? '—'} {tag2.trim() || 'Player 2'}
                    </h4>
                    <p className="vsb-sim-line">
                      <strong>{settlementSim.headline}</strong>
                      <span>{settlementSim.detail}</span>
                    </p>
                    <ul className="vsb-sim-facts">
                      <li>
                        <span>Primary OCR confidence</span>
                        <strong>{pct(primaryConf)}</strong>
                      </li>
                      <li>
                        <span>Total Match Damage OCR</span>
                        <strong>
                          {damage1 ?? '—'} – {damage2 ?? '—'} ({pct(damageConf)})
                        </strong>
                      </li>
                      <li>
                        <span>Simulated winner prize (fee {payout.feePct}%)</span>
                        <strong>{money(payout.netWinnerPayout)}</strong>
                      </li>
                      <li>
                        <span>Escrow / wallet writes</span>
                        <strong>NONE · sandbox simulation</strong>
                      </li>
                    </ul>
                    <p className="vsb-sim-foot">
                      Settlement rule applied in preview: {settlementSim.outcome}. Real sessions never open a settlement
                      (<code>settlement_id = null</code>), so no entry fee is locked and no prize is paid.
                    </p>
                  </div>

                  <div className="vsb-sim-card">
                    <span className="eyebrow">BRACKET TOURNAMENT</span>
                    <h4>
                      {settlementSim.winnerSlot === 'player1'
                        ? `${tag1.trim() || 'Player 1'} advances`
                        : settlementSim.winnerSlot === 'player2'
                          ? `${tag2.trim() || 'Player 2'} advances`
                          : tieKind === 'sports' && settlementSim.outcome === 'overtime_replay'
                            ? 'Bracket holds · replay required'
                            : 'Bracket awaits a verified winner'}
                    </h4>
                    <p className="vsb-sim-line">
                      <strong>Bracket advance preview</strong>
                      <span>
                        A real tournament settlement would advance the winner in the bracket and update the final when
                        both feeders finish. Here the bracket, tournament status and champion stay untouched.
                      </span>
                    </p>
                    <ul className="vsb-sim-facts">
                      <li>
                        <span>Bracket mutation</span>
                        <strong>NONE · simulation only</strong>
                      </li>
                      <li>
                        <span>Tournament entry fee</span>
                        <strong>{money(payout.totalPot)} simulated pool</strong>
                      </li>
                      <li>
                        <span>Prize payout preview</span>
                        <strong>{money(payout.netWinnerPayout)} net to winner side</strong>
                      </li>
                      <li>
                        <span>Worker settlement id</span>
                        <strong>{lane1.snapshot?.settlement_id ?? lane2.snapshot?.settlement_id ?? 'null'}</strong>
                      </li>
                    </ul>
                    <p className="vsb-sim-foot">
                      Same OCR reading, same tie-breaker rules; the difference is only whether a real Part 3 settlement
                      exists. Sandbox mode keeps the tournament and escrow completely untouched.
                    </p>
                  </div>
                </div>
              )}
            </section>

            <section className="sbs-section" aria-labelledby="vsb-tiebreak-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">INTERACTIVE TIE-BREAKER SIMULATOR</span>
                  <h3 id="vsb-tiebreak-title">Tie-Breaker Test Lab</h3>
                </div>
                <span className="sbs-sec-pill">
                  {tieKind === 'battle_damage'
                    ? 'BATTLE DAMAGE · 92% AI GATE'
                    : tieKind === 'sports'
                      ? 'SPORTS · OVERTIME_REPLAY'
                      : 'SUDDEN DEATH'}
                </span>
              </div>

              <p className="sbs-formula-subnote">
                Prefilled from the real OCR readings. Edit the numbers to test ties: battle-damage games compare Total
                Match Damage when primary scores are tied (needs AI confidence &gt;= 92%); sports ties route to
                OVERTIME_REPLAY and keep escrow locked until the replay. Nothing here writes a settlement.
              </p>

              <div className="vsb-tie-grid">
                <label className="vsb-tie-field" htmlFor="vsb-sim-p1">
                  <span>P1 {primaryLabel}</span>
                  <input
                    id="vsb-sim-p1"
                    className="field-input"
                    type="number"
                    inputMode="decimal"
                    value={simP1}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimP1(event.target.value);
                    }}
                  />
                </label>
                <label className="vsb-tie-field" htmlFor="vsb-sim-p2">
                  <span>P2 {primaryLabel}</span>
                  <input
                    id="vsb-sim-p2"
                    className="field-input"
                    type="number"
                    inputMode="decimal"
                    value={simP2}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimP2(event.target.value);
                    }}
                  />
                </label>
                <label className="vsb-tie-field" htmlFor="vsb-sim-d1">
                  <span>P1 TOTAL DAMAGE</span>
                  <input
                    id="vsb-sim-d1"
                    className="field-input"
                    type="number"
                    inputMode="decimal"
                    value={simD1}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimD1(event.target.value);
                    }}
                  />
                </label>
                <label className="vsb-tie-field" htmlFor="vsb-sim-d2">
                  <span>P2 TOTAL DAMAGE</span>
                  <input
                    id="vsb-sim-d2"
                    className="field-input"
                    type="number"
                    inputMode="decimal"
                    value={simD2}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimD2(event.target.value);
                    }}
                  />
                </label>
                <label className="vsb-tie-field" htmlFor="vsb-sim-conf">
                  <span>PRIMARY AI CONFIDENCE %</span>
                  <input
                    id="vsb-sim-conf"
                    className="field-input"
                    type="number"
                    inputMode="numeric"
                    value={simConf}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimConf(event.target.value);
                    }}
                  />
                </label>
                <label className="vsb-tie-field" htmlFor="vsb-sim-dconf">
                  <span>DAMAGE AI CONFIDENCE %</span>
                  <input
                    id="vsb-sim-dconf"
                    className="field-input"
                    type="number"
                    inputMode="numeric"
                    value={simDmgConf}
                    onChange={(event) => {
                      simTouchedRef.current = true;
                      setSimDmgConf(event.target.value);
                    }}
                  />
                </label>
              </div>

              <div className="vsb-tie-actions">
                <button type="button" className="btn btn-primary btn-sm" onClick={handleSimulate}>
                  <Sparkles size={14} aria-hidden="true" /> Simulate Tie-Breaker
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    simTouchedRef.current = false;
                    setSimP1(String(primary1 ?? 0));
                    setSimP2(String(primary2 ?? 0));
                    setSimD1(damage1 !== null ? String(damage1) : '');
                    setSimD2(damage2 !== null ? String(damage2) : '');
                    setSimConf(primaryConf !== null ? String(Math.round(primaryConf * 100)) : '');
                    setSimDmgConf(damageConf !== null ? String(Math.round(damageConf * 100)) : '');
                    setSimResult(null);
                  }}
                >
                  Reset from OCR
                </button>
              </div>

              {simResult ? (
                <div className={`vsb-sim-result ${simResult.winnerSlot ? 'is-ok' : simResult.outcome === 'manual_review' ? 'is-warn' : 'is-info'}`} role="status">
                  <strong>{simResult.headline}</strong>
                  <span>{simResult.detail}</span>
                  <em>
                    Outcome: <code>{simResult.outcome}</code> · winner:{' '}
                    {simResult.winnerSlot ? (simResult.winnerSlot === 'player1' ? 'Player 1' : 'Player 2') : 'none'} ·
                    AI gate {simResult.aiGatePassed ? 'passed' : 'needs staff review'}
                  </em>
                </div>
              ) : (
                <p className="sbs-formula-subnote">
                  Press <strong>Simulate Tie-Breaker</strong> to test a tied primary score against the selected game’s
                  tie-breaker rule.
                </p>
              )}
            </section>

            <section className="sbs-section" aria-labelledby="vsb-integrity-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">LIVE INTEGRITY CHECKS</span>
                  <h3 id="vsb-integrity-title">Stream Integrity Checklist</h3>
                </div>
                <span className="sbs-sec-pill">REAL WORKER STATE</span>
              </div>

              <div className="vsb-integrity-grid">
                {([lane1, lane2] as LaneState[]).map((lane) => {
                  const snap = lane.snapshot;
                  const integrity = lane.frame?.integrity ?? snap?.integrity ?? null;
                  const capture = lane.frame?.capture ?? snap?.capture ?? null;
                  const frames =
                    integrity?.frames_ingested ??
                    snap?.integrity?.frames_ingested ??
                    snap?.counters?.frames_ingested ??
                    0;
                  const rows: Array<{ label: string; value: string; ok: boolean | null }> = [
                    {
                      label: 'Sandbox isolation (no settlement / escrow)',
                      value: snap ? (snap.sandbox && snap.settlement_id === null ? 'sandbox: true · settlement_id: null' : 'unexpected settlement state') : 'no session yet',
                      ok: snap ? snap.sandbox && snap.settlement_id === null : null,
                    },
                    {
                      label: 'Stream connected / capture',
                      value: capture?.error
                        ? capture.error
                        : capture?.running
                          ? `capturing ${capture.mode === 'vod' ? 'VOD' : 'live channel'}`
                          : capture?.complete
                            ? 'VOD capture complete (EOF)'
                            : lane.status === 'paused'
                              ? 'paused (session stopped)'
                              : snap
                                ? 'waiting for capture'
                                : 'idle',
                      ok: capture ? (!capture.error ? true : false) : null,
                    },
                    {
                      label: 'Worker game state',
                      value: integrity?.game_state ?? snap?.game_state ?? '—',
                      ok: Boolean(snap),
                    },
                    {
                      label: 'Review state',
                      value: integrity?.review_state ?? snap?.review_state ?? '—',
                      ok: snap ? String(integrity?.review_state ?? snap.review_state) !== 'INTERRUPTED_REVIEW' : null,
                    },
                    {
                      label: 'Frames ingested / boxes',
                      value: `${frames} frames · ${laneBoxes(lane).length} OCR boxes`,
                      ok: snap ? frames > 0 : null,
                    },
                    {
                      label: 'Offline seconds',
                      value: `${Number(integrity?.offline_seconds ?? 0).toFixed(1)}s`,
                      ok: snap ? Number(integrity?.offline_seconds ?? 0) < 15 : null,
                    },
                    {
                      label: 'Early forfeit / spectator freeze',
                      value: `${integrity?.early_forfeit ? 'early forfeit' : 'no early forfeit'} · ${
                        integrity?.spectator_frozen ? 'spectator frozen' : 'spectator active'
                      }`,
                      ok: snap ? !integrity?.early_forfeit && !integrity?.spectator_frozen : null,
                    },
                    {
                      label: 'Pipeline errors',
                      value: String(integrity?.pipeline_errors ?? snap?.counters?.pipeline_errors ?? 0),
                      ok: snap ? Number(integrity?.pipeline_errors ?? snap?.counters?.pipeline_errors ?? 0) === 0 : null,
                    },
                    {
                      label: 'End screen / burst flags',
                      value: Object.entries(integrity?.flags ?? {})
                        .filter(([, activeFlag]) => activeFlag)
                        .map(([flag]) => flag)
                        .join(', ') || 'none',
                      ok: snap ? true : null,
                    },
                  ];
                  return (
                    <div key={lane.slot} className="vsb-check-card">
                      <header>
                        <span className={`watch-stage-p ${lane.slot === 'player1' ? 'p1' : 'p2'}`}>P{lane.number}</span>
                        <strong>{lane.slot === 'player1' ? tag1.trim() || 'Player 1' : tag2.trim() || 'Player 2'}</strong>
                        <em>{lane.sessionId ?? 'no session'}</em>
                      </header>
                      <ul className="vsb-check-list">
                        {rows.map((row) => (
                          <li key={row.label} className={row.ok === null ? '' : row.ok ? 'is-ok' : 'is-bad'}>
                            <span className="vsb-check-dot" aria-hidden="true">
                              {row.ok === null ? '•' : row.ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}
                            </span>
                            <span className="vsb-check-label">{row.label}</span>
                            <strong>{row.value}</strong>
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
            </section>

            <section className="sbs-section" aria-labelledby="vsb-log-title">
              <div className="sbs-sec-head">
                <div>
                  <span className="eyebrow">TIMESTAMPED EVENT LOG</span>
                  <h3 id="vsb-log-title">Event Audit Log</h3>
                </div>
                <span className="sbs-log-count">
                  {logs.length} sandbox {logs.length === 1 ? 'entry' : 'entries'} · {workerUpdates.length} worker updates ·{' '}
                  {workerSignals.length} signals
                </span>
              </div>

              <div className="sbs-log" role="log" aria-label="Sandbox event audit log">
                {logs.length === 0 && workerUpdates.length === 0 && workerSignals.length === 0 ? (
                  <div className="sbs-log-empty">
                    No events yet. Press <strong>Sync &amp; Start Both Videos</strong> to open the real worker sessions.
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
                    {workerUpdates.map((update) => (
                      <li key={update.key} className="sbs-log-row kind-score vsb-log-worker">
                        <div className="sbs-log-meta">
                          <time>{update.at ? new Date(update.at * 1000).toLocaleTimeString('en-US', { hour12: false }) : '—'}</time>
                          <span>{update.lane}</span>
                        </div>
                        <div className="sbs-log-body">
                          <div className="sbs-log-head">
                            <span className="sbs-log-kind kind-score">OCR UPDATE</span>
                            <strong>Worker stat update</strong>
                          </div>
                          <p>{update.text}</p>
                        </div>
                      </li>
                    ))}
                    {workerSignals.map((signal) => (
                      <li key={signal.key} className="sbs-log-row kind-anticheat vsb-log-worker">
                        <div className="sbs-log-meta">
                          <time>—</time>
                          <span>{signal.lane}</span>
                        </div>
                        <div className="sbs-log-body">
                          <div className="sbs-log-head">
                            <span className="sbs-log-kind kind-anticheat">WORKER SIGNAL</span>
                            <strong>Severity {signal.severity}</strong>
                          </div>
                          <p>{signal.text}</p>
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
    );
  },
);
