/**
 * Client helpers for the Python AI Vision Worker (FastAPI router prefix `/vision`).
 *
 * Used by the Staff Console AI Stream Sandbox (Part 4) to run ephemeral
 * `sandbox: true` sessions against real live Twitch channels or recorded VODs.
 * Sandbox sessions never open a settlement and never write wallets/escrow.
 */
import { aiWorkerAuthHeaders } from './workerUrl';

export type VisionPlayerSlot = 'player1' | 'player2';

export interface VisionOcrBox {
  roi_id: string;
  text: string;
  confidence: number;
  x: number;
  y: number;
  w: number;
  h: number;
  x_pct: number;
  y_pct: number;
  w_pct: number;
  h_pct: number;
  gamertag_match?: boolean;
}

export interface VisionCaptureState {
  auto: boolean;
  running: boolean;
  error: string | null;
  complete?: boolean;
  mode?: string;
  sandbox?: boolean;
  vod_url?: string | null;
}

export interface VisionIntegrity {
  game_state: string;
  review_state: string;
  offline_since: number | null;
  offline_seconds: number;
  early_forfeit: boolean;
  spectator_frozen: boolean;
  flags: Record<string, boolean>;
  frames_ingested: number;
  pipeline_errors: number;
  stream_connected: boolean;
}

export interface VisionSessionCounters {
  frames_ingested: number;
  normal_samples: number;
  bursts: number;
  burst_frames: number;
  updates_emitted: number;
  summary_updates: number;
  signals_raised: number;
  offline_events: number;
  pipeline_errors: number;
  persist_errors: number;
}

export interface VisionSessionSnapshot {
  session_id: string;
  game_id: string;
  game_label: string;
  family?: string;
  template_source: string;
  scope: Record<string, string | null>;
  scope_key: string;
  player_slot: VisionPlayerSlot;
  gamertag: string;
  twitch_login: string;
  game_state: string;
  review_state: string;
  stats: Record<string, unknown>;
  final_result: Record<string, unknown> | null;
  settlement_id: string | null;
  settlement_status: string | null;
  counters: VisionSessionCounters;
  signals: Array<Record<string, unknown>>;
  recent_updates: Array<Record<string, unknown>>;
  capture: VisionCaptureState;
  sandbox: boolean;
  sandbox_id: string | null;
  last_boxes: VisionOcrBox[];
  last_confidences: Record<string, number>;
  integrity: VisionIntegrity;
  closed: boolean;
  created_at: number;
}

export interface VisionFrameSnapshot {
  session_id: string;
  has_frame: boolean;
  image_data_url: string | null;
  frame_at: number | null;
  width: number;
  height: number;
  boxes: VisionOcrBox[];
  confidences: Record<string, number>;
  stats: Record<string, unknown>;
  final_result: Record<string, unknown> | null;
  game_state: string;
  review_state: string;
  integrity: VisionIntegrity;
  capture: VisionCaptureState;
  sandbox: boolean;
}

export interface VisionHealth {
  status: string;
  service?: string;
  active_sessions?: number;
  sandbox_sessions?: number;
  persistence?: { configured?: boolean; repository?: string };
}

export class VisionWorkerError extends Error {
  status: number | null;
  offline: boolean;

  constructor(message: string, status: number | null = null, offline = false) {
    super(message);
    this.name = 'VisionWorkerError';
    this.status = status;
    this.offline = offline;
  }
}

/** Same-origin `/vision` (proxied by Vite dev/preview and the Netlify edge proxy). */
export function visionApiBase(): string {
  return '/vision';
}

export const VISION_START_COMMAND = 'cd ai-referee && uvicorn main:app --host 0.0.0.0 --port 8000';

function detailFromBody(text: string, status: number): string {
  if (!text.trim()) return `AI Vision Worker returned HTTP ${status}.`;
  try {
    const parsed = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown };
    if (typeof parsed.detail === 'string' && parsed.detail.trim()) return parsed.detail.trim();
    if (Array.isArray(parsed.detail)) {
      const parts = parsed.detail
        .map((item) => (item && typeof item === 'object' && 'msg' in item ? String((item as { msg?: unknown }).msg) : ''))
        .filter(Boolean);
      if (parts.length) return parts.join('; ');
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
  } catch {
    // Not JSON: fall through to the raw body.
  }
  return text.trim().slice(0, 300);
}

async function visionRequest<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  const auth = await aiWorkerAuthHeaders();
  try {
    response = await fetch(`${visionApiBase()}${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...auth,
        ...(init?.headers ?? {}),
      },
      cache: 'no-store',
    });
  } catch {
    throw new VisionWorkerError(
      `AI Vision Worker did not answer on ${visionApiBase()}. Start it with: ${VISION_START_COMMAND}`,
      null,
      true,
    );
  }
  const text = await response.text();
  if (!response.ok) {
    const offline = response.status === 503 || response.status === 502 || /AI_REFEREE_OFFLINE/.test(text);
    const detail = detailFromBody(text, response.status);
    throw new VisionWorkerError(
      offline
        ? `AI Vision Worker is offline (HTTP ${response.status}). Start it with: ${VISION_START_COMMAND}`
        : detail,
      response.status,
      offline,
    );
  }
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new VisionWorkerError('AI Vision Worker returned a non-JSON response.', response.status, false);
  }
}

export async function checkVisionHealth(): Promise<VisionHealth> {
  return visionRequest<VisionHealth>('/health');
}

export interface CreateVisionSandboxInput {
  gameId: string;
  playerSlot: VisionPlayerSlot;
  gamertag: string;
  twitchLogin: string;
  vodUrl?: string | null;
  sandboxId?: string | null;
  autoCapture?: boolean;
}

export async function createVisionSandboxSession(input: CreateVisionSandboxInput): Promise<VisionSessionSnapshot> {
  const body: Record<string, unknown> = {
    game_id: input.gameId,
    player_slot: input.playerSlot,
    gamertag: input.gamertag.trim(),
    twitch_login: (input.twitchLogin || (input.vodUrl ? 'vod' : '')).trim().replace(/^@/, '').toLowerCase(),
    sandbox: true,
    auto_capture: input.autoCapture !== false,
  };
  if (input.sandboxId) body.sandbox_id = input.sandboxId;
  if (input.vodUrl) body.vod_url = input.vodUrl;
  return visionRequest<VisionSessionSnapshot>('/sessions', { method: 'POST', body: JSON.stringify(body) });
}

export async function fetchVisionSession(sessionId: string): Promise<VisionSessionSnapshot> {
  return visionRequest<VisionSessionSnapshot>(`/sessions/${encodeURIComponent(sessionId)}`);
}

export async function fetchVisionFrame(sessionId: string): Promise<VisionFrameSnapshot> {
  return visionRequest<VisionFrameSnapshot>(`/sessions/${encodeURIComponent(sessionId)}/frame`);
}

export async function stopVisionSession(sessionId: string): Promise<void> {
  await visionRequest<unknown>(`/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
}

/* ------------------------------------------------------------------ */
/* Latest real sandbox frame hand-off to the Owner AI Game Mapper      */
/* ------------------------------------------------------------------ */

export const VISION_SANDBOX_FRAME_KEY = 'vanta:vision-sandbox:last-frame';

export interface SandboxFrameForMapper {
  imageDataUrl: string;
  width: number;
  height: number;
  gameId: string;
  gameLabel: string;
  tag: string;
  at: number;
}

/** Store the latest Player 1 worker frame so AI Game Mapper can "Grab Frame from Live Sandbox". */
export function saveSandboxFrameForMapper(frame: SandboxFrameForMapper): void {
  if (typeof window === 'undefined' || !frame.imageDataUrl) return;
  try {
    window.localStorage.setItem(VISION_SANDBOX_FRAME_KEY, JSON.stringify(frame));
  } catch {
    // Storage full or disabled: grabbing a frame from the sandbox is best-effort.
  }
}

export function loadSandboxFrameForMapper(): SandboxFrameForMapper | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(VISION_SANDBOX_FRAME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SandboxFrameForMapper>;
    if (!parsed || typeof parsed.imageDataUrl !== 'string' || !parsed.imageDataUrl.startsWith('data:image/')) return null;
    return {
      imageDataUrl: parsed.imageDataUrl,
      width: Number(parsed.width) || 0,
      height: Number(parsed.height) || 0,
      gameId: String(parsed.gameId ?? ''),
      gameLabel: String(parsed.gameLabel ?? ''),
      tag: String(parsed.tag ?? ''),
      at: Number(parsed.at) || Date.now(),
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* H2H / Tournament tie-breaker simulator (pure)                       */
/* ------------------------------------------------------------------ */

export type VisionTieKind = 'battle_damage' | 'sports' | 'none';
export type VisionTieBreakKind = VisionTieKind;

export interface VisionTieBreakInput {
  tieKind: VisionTieKind;
  primary1: number;
  primary2: number;
  damage1?: number | null;
  damage2?: number | null;
  aiConfidence?: number | null;
  damageConfidence?: number | null;
}

export type VisionTieBreakOutcome =
  | 'winner_player1'
  | 'winner_player2'
  | 'damage_tiebreak_player1'
  | 'damage_tiebreak_player2'
  | 'overtime_replay'
  | 'sudden_death'
  | 'manual_review';

export interface VisionTieBreakResult {
  outcome: VisionTieBreakOutcome;
  winnerSlot: VisionPlayerSlot | null;
  headline: string;
  detail: string;
  aiGatePassed: boolean;
}

function safeNum(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function pct(value: number | null | undefined): string {
  const n = safeNum(value);
  return n === null ? 'n/a' : `${Math.round(Math.min(1, Math.max(0, n)) * 100)}%`;
}

/**
 * Mirrors the Part 3 worker settlement rules for sandbox display only:
 *  - higher primary OCR reading wins;
 *  - battle_damage tie: higher Total Match Damage wins (AI confidence >= 92%);
 *  - sports tie: OVERTIME_REPLAY (report + fresh blind window, no winner);
 *  - other ties: sudden death (next score wins).
 */
export function simulateVisionTieBreak(input: VisionTieBreakInput): VisionTieBreakResult {
  const p1 = safeNum(input.primary1) ?? 0;
  const p2 = safeNum(input.primary2) ?? 0;
  const aiConfidence = safeNum(input.aiConfidence);
  const aiGatePassed = aiConfidence === null || aiConfidence >= 0.92;
  if (p1 > p2) {
    return {
      outcome: 'winner_player1',
      winnerSlot: 'player1',
      headline: 'Player 1 wins on the primary reading',
      detail: `Primary OCR reading ${p1} – ${p2}. No tie-breaker needed.`,
      aiGatePassed,
    };
  }
  if (p2 > p1) {
    return {
      outcome: 'winner_player2',
      winnerSlot: 'player2',
      headline: 'Player 2 wins on the primary reading',
      detail: `Primary OCR reading ${p1} – ${p2}. No tie-breaker needed.`,
      aiGatePassed,
    };
  }
  if (input.tieKind === 'battle_damage') {
    const d1 = safeNum(input.damage1);
    const d2 = safeNum(input.damage2);
    const dmgConf = safeNum(input.damageConfidence);
    const dmgGate = dmgConf === null || dmgConf >= 0.92;
    if (d1 === null || d2 === null) {
      return {
        outcome: 'manual_review',
        winnerSlot: null,
        headline: 'Tie-breaker needed · Total Match Damage reading missing',
        detail: `Primary score is tied ${p1} – ${p2}. Enter both Total Match Damage values to simulate the battle-damage tie-breaker.`,
        aiGatePassed: false,
      };
    }
    if (d1 === d2) {
      return {
        outcome: 'manual_review',
        winnerSlot: null,
        headline: 'Tie-breaker still tied · staff review',
        detail: `Primary ${p1} – ${p2} and Total Match Damage ${d1} – ${d2} are both tied. Staff must rule manually.`,
        aiGatePassed: false,
      };
    }
    if (!dmgGate) {
      return {
        outcome: 'manual_review',
        winnerSlot: null,
        headline: 'Damage AI confidence below 92% · manual review',
        detail: `Total Match Damage ${d1} – ${d2} was read at ${pct(dmgConf)} confidence. Below the 92% gate the case goes to staff instead of auto-settling.`,
        aiGatePassed: false,
      };
    }
    const winner: VisionPlayerSlot = d1 > d2 ? 'player1' : 'player2';
    return {
      outcome: winner === 'player1' ? 'damage_tiebreak_player1' : 'damage_tiebreak_player2',
      winnerSlot: winner,
      headline: `${winner === 'player1' ? 'Player 1' : 'Player 2'} wins the Total Match Damage tie-breaker`,
      detail: `Primary tied ${p1} – ${p2}; Total Match Damage ${d1} – ${d2} at ${pct(dmgConf)} confidence (gate >= 92%). The higher damage value awards the win.`,
      aiGatePassed: true,
    };
  }
  if (input.tieKind === 'sports') {
    return {
      outcome: 'overtime_replay',
      winnerSlot: null,
      headline: 'OVERTIME_REPLAY · re-arm both watchers',
      detail: `Tied ${p1} – ${p2} in a sports title. The settlement increments the round, keeps escrow locked, clears AI readings and waits for the replay; no winner is declared.`,
      aiGatePassed,
    };
  }
  return {
    outcome: 'sudden_death',
    winnerSlot: null,
    headline: 'SUDDEN DEATH · next score wins',
    detail: `Tied ${p1} – ${p2} with no configured automatic tie-breaker. The next verified score wins.`,
    aiGatePassed,
  };
}
