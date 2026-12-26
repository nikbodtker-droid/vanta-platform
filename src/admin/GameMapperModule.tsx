import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Crosshair,
  Layers,
  Loader2,
  Lock,
  MousePointer2,
  Plus,
  RefreshCw,
  Save,
  ScanLine,
  Trash2,
  Upload,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { useBackend } from '../context/BackendContext';
import { supabase } from '../lib/supabase';
import { formatDateTime } from '../lib/format';
import { Panel, StatusPill } from './AdminUi';

/** localStorage key written by the AI Stream Sandbox inspector ("Grab Frame from Live Sandbox"). */
export const VISION_SANDBOX_FRAME_KEY = 'vanta:vision-sandbox:last-frame';

type MetricKey = 'kills' | 'damage' | 'assists' | 'objectives' | 'points' | 'rank' | 'match_end';
type AnchorKey = 'fixed' | 'gamertag_locked';
type ScanKey = 'live' | 'scoreboard';

const METRICS: Array<{ key: MetricKey; label: string }> = [
  { key: 'kills', label: 'Kills' },
  { key: 'damage', label: 'Damage' },
  { key: 'assists', label: 'Assists' },
  { key: 'objectives', label: 'Contracts/Objectives' },
  { key: 'points', label: 'Score/Points' },
  { key: 'rank', label: 'Leaderboard Rank' },
  { key: 'match_end', label: 'Match End Trigger' },
];

const METRIC_LABEL: Record<MetricKey, string> = Object.fromEntries(
  METRICS.map((metric) => [metric.key, metric.label]),
) as Record<MetricKey, string>;

const ANCHORS: Array<{ key: AnchorKey; label: string; hint: string }> = [
  { key: 'fixed', label: 'Fixed Screen Zone', hint: 'Reads the same percentage box on every frame.' },
  { key: 'gamertag_locked', label: 'Gamertag Row-Locked', hint: 'Stored row-lock hint for the CV worker (player gamertag row).' },
];

const SCANS: Array<{ key: ScanKey; label: string; hint: string }> = [
  { key: 'live', label: 'Live HUD', hint: 'Read on normal gameplay samples.' },
  { key: 'scoreboard', label: 'Scoreboard / End-of-Match', hint: 'Read on scoreboard and end-screen bursts.' },
];

const METRIC_KEYS = new Set<string>(METRICS.map((metric) => metric.key));
const ANCHOR_KEYS = new Set<string>(ANCHORS.map((anchor) => anchor.key));
const SCAN_KEYS = new Set<string>(SCANS.map((scan) => scan.key));

export interface MapperBox {
  id: string;
  metric: MetricKey;
  label: string;
  anchor: AnchorKey;
  scan: ScanKey;
  /** Normalized 0..1 coordinates relative to the frame (top-left origin). */
  x: number;
  y: number;
  w: number;
  h: number;
}

interface FrameSample {
  dataUrl: string;
  width: number;
  height: number;
  name: string;
  source: 'upload' | 'live_sandbox';
  capturedForGame?: string | null;
  capturedAt?: number | null;
}

interface ActiveTemplateRow {
  id: string;
  name: string;
  version: number;
  hud_type: string;
  regions: unknown;
  is_active: boolean;
  notes: string | null;
  updated_at?: string | null;
  created_at?: string | null;
}

interface SaveRpcResult {
  ok?: boolean;
  game_id?: string;
  game_name?: string;
  region_count?: number;
  saved?: Array<{ name?: string; version?: number; hud_type?: string; regions?: unknown }>;
  audit_log_id?: number | string | null;
}

interface SavedSummary {
  gameId: string;
  gameName: string;
  regionCount: number;
  saved: Array<{ name: string; version: number; hudType: string; regionCount: number }>;
  auditLogId: string;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function newBoxId(): string {
  return `box_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function metricLabel(metric: MetricKey): string {
  return METRIC_LABEL[metric] ?? metric;
}

function regionCount(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function regionFields(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const fields: string[] = [];
  for (const region of value) {
    if (!region || typeof region !== 'object') continue;
    const record = region as Record<string, unknown>;
    const raw = String(record.field ?? record.metric ?? record.id ?? '').trim();
    if (!raw) continue;
    const role = String(record.role ?? '').trim();
    fields.push(role ? `${raw} (${role})` : raw);
  }
  return fields;
}

function messageOf(error: unknown): string {
  const raw =
    error && typeof error === 'object' && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : String(error ?? '');
  if (/FORBIDDEN/i.test(raw)) return 'Owner role required: sign in as an active Owner to save templates.';
  if (/GAME_NOT_FOUND/i.test(raw)) return 'That game is not configured on the platform. Pick an existing Game Title.';
  if (/REGIONS_REQUIRED/i.test(raw)) return 'Draw at least one stat box before saving.';
  if (/INVALID_REGION/i.test(raw)) return 'One box has invalid coordinates. Delete it and draw it again.';
  if (/TOO_MANY_REGIONS/i.test(raw)) return 'A template can hold at most 24 stat boxes.';
  if (/owner_save_ocr_template|does not exist|schema cache/i.test(raw)) {
    return 'AI Game Mapper RPC is not applied on the database yet. Apply migration 20261225000006_staff_console_part4.sql.';
  }
  return raw || 'Save failed. Try again.';
}

function loadImageSize(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || typeof Image === 'undefined') {
      reject(new Error('Image loading is unavailable in this environment.'));
      return;
    }
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth || img.width || 1920, height: img.naturalHeight || img.height || 1080 });
    img.onerror = () => reject(new Error('The image could not be decoded. Use a PNG, JPEG or WebP screenshot.'));
    img.src = dataUrl;
  });
}

function readSandboxFrame(): FrameSample | null {
  if (typeof window === 'undefined') return null;
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(VISION_SANDBOX_FRAME_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const dataUrl = String(parsed.imageDataUrl ?? parsed.dataUrl ?? parsed.image ?? '').trim();
    if (!dataUrl.startsWith('data:image/')) return null;
    const width = Number(parsed.width) > 0 ? Math.round(Number(parsed.width)) : 1920;
    const height = Number(parsed.height) > 0 ? Math.round(Number(parsed.height)) : 1080;
    const capturedAtRaw = parsed.at ?? parsed.capturedAt ?? null;
    const capturedAt = typeof capturedAtRaw === 'number' && Number.isFinite(capturedAtRaw) ? capturedAtRaw : null;
    return {
      dataUrl,
      width,
      height,
      name: `Live Sandbox frame${parsed.gamertag ? ` · ${String(parsed.gamertag)}` : ''}`,
      source: 'live_sandbox',
      capturedForGame: parsed.gameId ? String(parsed.gameId) : null,
      capturedAt,
    };
  } catch {
    return null;
  }
}

/** Owner-only no-code visual OCR mapper. Only maps boxes onto existing configured games. */
export function GameMapperModule() {
  const { db, toast } = useApp();
  const backend = useBackend();
  const games = useMemo(() => db.games.filter((game) => game.status === 'active'), [db.games]);
  const preferredGameId = useMemo(() => {
    const warzone = games.find((game) => game.id === 'warzone');
    return warzone?.id ?? games[0]?.id ?? '';
  }, [games]);

  const [gameId, setGameId] = useState(preferredGameId);
  const [image, setImage] = useState<FrameSample | null>(null);
  const [boxes, setBoxes] = useState<MapperBox[]>([]);
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);

  const [draftMetric, setDraftMetric] = useState<MetricKey>('kills');
  const [draftAnchor, setDraftAnchor] = useState<AnchorKey>('fixed');
  const [draftScan, setDraftScan] = useState<ScanKey>('live');
  const [drawingArmed, setDrawingArmed] = useState(false);
  const [dragRect, setDragRect] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [drawHint, setDrawHint] = useState('');

  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saved, setSaved] = useState<SavedSummary | null>(null);

  const [templates, setTemplates] = useState<ActiveTemplateRow[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [templatesError, setTemplatesError] = useState('');
  const [imageError, setImageError] = useState('');

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const gameIdRef = useRef(gameId);
  gameIdRef.current = gameId;

  const game = games.find((item) => item.id === gameId) ?? null;
  const selectedBox = boxes.find((box) => box.id === selectedBoxId) ?? null;

  const backendReady = backend.ready && Boolean(supabase);
  const signedIn = backend.signedIn;
  const profileIsOwner = backend.profile?.role === 'owner' && backend.profile?.staff_status === 'active';
  const canSave = backendReady && signedIn && profileIsOwner && Boolean(gameId) && Boolean(image) && boxes.length > 0 && !saving;

  // Keep the selected game valid if the configured games list changes.
  useEffect(() => {
    if (gameId && games.some((item) => item.id === gameId)) return;
    setGameId(preferredGameId);
  }, [gameId, games, preferredGameId]);

  // Changing the game clears boxes (they belong to the previous game's frame mapping).
  const previousGameRef = useRef(gameId);
  useEffect(() => {
    if (previousGameRef.current === gameId) return;
    previousGameRef.current = gameId;
    setBoxes([]);
    setSelectedBoxId(null);
    setSaved(null);
    setSaveError('');
    setDrawingArmed(false);
    setDragRect(null);
    setDrawHint('');
  }, [gameId]);

  const loadTemplates = useCallback(
    async (targetGameId: string) => {
      if (!targetGameId || !supabase || !backend.ready || !backend.signedIn) {
        setTemplates([]);
        setTemplatesError('');
        return;
      }
      setTemplatesLoading(true);
      setTemplatesError('');
      try {
        const { data, error } = await supabase
          .from('game_ocr_templates')
          .select('id,name,version,hud_type,regions,is_active,notes,updated_at,created_at')
          .eq('game_id', targetGameId)
          .eq('is_active', true)
          .order('hud_type', { ascending: true })
          .order('name', { ascending: true });
        if (error) throw error;
        setTemplates((data ?? []) as ActiveTemplateRow[]);
      } catch (error) {
        setTemplates([]);
        const raw = messageOf(error);
        setTemplatesError(
          /does not exist|schema cache/i.test(raw)
            ? 'OCR templates are not set up on this database yet.'
            : raw,
        );
      } finally {
        setTemplatesLoading(false);
      }
    },
    [backend.ready, backend.signedIn],
  );

  useEffect(() => {
    void loadTemplates(gameId);
  }, [gameId, loadTemplates]);

  // Escape cancels an armed draw.
  useEffect(() => {
    if (!drawingArmed) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawingArmed(false);
        dragStartRef.current = null;
        setDragRect(null);
        setDrawHint('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawingArmed]);

  const normalizePoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const img = imgRef.current;
    if (!img) return null;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: clamp01((clientX - rect.left) / rect.width),
      y: clamp01((clientY - rect.top) / rect.height),
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drawingArmed || !image || event.button !== 0) return;
    const point = normalizePoint(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragStartRef.current = point;
    setDragRect({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
    setDrawHint('Drag to size the box, then release.');
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drawingArmed || !dragStartRef.current) return;
    const point = normalizePoint(event.clientX, event.clientY);
    if (!point) return;
    const start = dragStartRef.current;
    setDragRect({ x0: start.x, y0: start.y, x1: point.x, y1: point.y });
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!drawingArmed || !dragStartRef.current) return;
    const point = normalizePoint(event.clientX, event.clientY) ?? dragStartRef.current;
    const start = dragStartRef.current;
    dragStartRef.current = null;
    setDragRect(null);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const x = Math.min(start.x, point.x);
    const y = Math.min(start.y, point.y);
    const w = Math.abs(point.x - start.x);
    const h = Math.abs(point.y - start.y);
    if (w < 0.006 || h < 0.006) {
      setDrawHint('Box too small. Drag a larger rectangle on the screenshot (or press Esc to cancel).');
      return;
    }
    const box: MapperBox = {
      id: newBoxId(),
      metric: draftMetric,
      label: metricLabel(draftMetric),
      anchor: draftAnchor,
      scan: draftMetric === 'match_end' ? 'live' : draftScan,
      x: round6(x),
      y: round6(y),
      w: round6(w),
      h: round6(h),
    };
    setBoxes((prev) => [...prev, box]);
    setSelectedBoxId(box.id);
    setDrawingArmed(false);
    setDrawHint('');
    setSaved(null);
    setSaveError('');
  };

  const armDraw = () => {
    if (!image) {
      setImageError('Upload a screenshot or grab a frame from the Live Sandbox first.');
      return;
    }
    setImageError('');
    setSelectedBoxId(null);
    setDragRect(null);
    dragStartRef.current = null;
    setDrawingArmed((prev) => !prev);
    setDrawHint((prev) => (drawingArmed ? '' : 'Click and drag on the image to draw the new stat box. Press Esc to cancel.'));
  };

  const updateSelected = (patch: Partial<MapperBox>) => {
    if (!selectedBoxId) return;
    setBoxes((prev) =>
      prev.map((box) => {
        if (box.id !== selectedBoxId) return box;
        const next = { ...box, ...patch };
        if (patch.metric && patch.metric !== box.metric && (box.label === metricLabel(box.metric) || !box.label.trim())) {
          next.label = metricLabel(patch.metric);
        }
        if (next.metric === 'match_end') next.scan = 'live';
        return next;
      }),
    );
    setSaved(null);
    setSaveError('');
  };

  const removeBox = (boxId: string) => {
    setBoxes((prev) => prev.filter((box) => box.id !== boxId));
    setSelectedBoxId((prev) => (prev === boxId ? null : prev));
    setSaved(null);
    setSaveError('');
  };

  const clearBoxes = () => {
    setBoxes([]);
    setSelectedBoxId(null);
    setDrawingArmed(false);
    setDragRect(null);
    dragStartRef.current = null;
    setDrawHint('');
    setSaved(null);
    setSaveError('');
  };

  const applyFrame = async (frame: FrameSample) => {
    setImageError('');
    try {
      const size = await loadImageSize(frame.dataUrl);
      setImage({
        ...frame,
        width: size.width || frame.width,
        height: size.height || frame.height,
      });
      setBoxes([]);
      setSelectedBoxId(null);
      setDrawingArmed(false);
      setDragRect(null);
      dragStartRef.current = null;
      setDrawHint('');
      setSaved(null);
      setSaveError('');
    } catch (error) {
      setImageError(messageOf(error));
    }
  };

  const handleFile = (file: File | null) => {
    if (!file) return;
    setImageError('');
    if (!/^image\/(png|jpeg|webp)$/i.test(file.type)) {
      setImageError('Use a PNG, JPEG or WebP screenshot.');
      return;
    }
    if (file.size > 12 * 1024 * 1024) {
      setImageError('Screenshot is too large (max 12 MB). Crop or compress it first.');
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => setImageError('Could not read the selected file.');
    reader.onload = () => {
      const dataUrl = String(reader.result ?? '');
      if (!dataUrl.startsWith('data:image/')) {
        setImageError('The selected file is not a readable image.');
        return;
      }
      void applyFrame({
        dataUrl,
        width: 1920,
        height: 1080,
        name: file.name || 'Uploaded screenshot',
        source: 'upload',
        capturedForGame: null,
      });
    };
    reader.readAsDataURL(file);
  };

  const handleGrabFrame = () => {
    setImageError('');
    const frame = readSandboxFrame();
    if (!frame) {
      setImageError(
        'No sandbox frame captured yet. Open AI Stream Sandbox → Real AI Vision Worker, start P1 or P2, then try again.',
      );
      return;
    }
    const capturedFor = frame.capturedForGame;
    if (capturedFor && games.some((item) => item.id === capturedFor)) {
      setGameId(capturedFor);
    }
    void applyFrame(frame);
    toast(`Grabbed latest Live Sandbox frame${capturedFor ? ` (${capturedFor})` : ''}.`, 'success');
  };

  const handleSave = async () => {
    if (saving) return;
    setSaveError('');
    setSaved(null);
    if (!backendReady) {
      setSaveError('Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY, then reload.');
      return;
    }
    if (!signedIn || !supabase) {
      setSaveError('Sign in with an active Owner account to save and activate templates.');
      return;
    }
    if (!gameId || !game) {
      setSaveError('Select an existing Game Title first.');
      return;
    }
    if (!image) {
      setSaveError('Upload a screenshot or grab a frame first.');
      return;
    }
    if (boxes.length === 0) {
      setSaveError('Draw at least one stat box before saving.');
      return;
    }
    const cleaned = boxes
      .map((box) => ({
        metric: box.metric,
        label: (box.label || metricLabel(box.metric)).trim().slice(0, 48),
        anchor: box.anchor,
        scan: box.metric === 'match_end' ? 'live' : box.scan,
        x: round6(clamp01(box.x)),
        y: round6(clamp01(box.y)),
        w: round6(clamp01(Math.min(box.w, 1 - clamp01(box.x)))),
        h: round6(clamp01(Math.min(box.h, 1 - clamp01(box.y)))),
      }))
      .filter((box) => box.w > 0 && box.h > 0);
    if (cleaned.length === 0) {
      setSaveError('One box has zero width or height. Delete it and draw it again.');
      return;
    }
    const defaultReason = `AI Game Mapper: saved ${cleaned.length} visual bounding box${cleaned.length === 1 ? '' : 'es'} for ${game.name} (${game.id})`;
    setSaving(true);
    try {
      const { data, error } = await supabase.rpc('owner_save_ocr_template', {
        p_game_id: game.id,
        p_template: {
          frame_width: Math.max(1, Math.round(image.width)),
          frame_height: Math.max(1, Math.round(image.height)),
          source: image.source,
          regions: cleaned,
        },
        p_reason: reason.trim() || defaultReason,
      });
      if (error) throw error;
      const result = (data ?? {}) as SaveRpcResult;
      const savedRows = Array.isArray(result.saved) ? result.saved : [];
      const summary: SavedSummary = {
        gameId: String(result.game_id ?? game.id),
        gameName: String(result.game_name ?? game.name),
        regionCount: Number(result.region_count ?? cleaned.length),
        saved: savedRows.map((row) => ({
          name: String(row?.name ?? 'vanta-mapper'),
          version: Number(row?.version ?? 1),
          hudType: String(row?.hud_type ?? ''),
          regionCount: regionCount(row?.regions),
        })),
        auditLogId: result.audit_log_id != null ? String(result.audit_log_id) : '',
      };
      setSaved(summary);
      setReason('');
      toast(
        `AI Game Mapper saved ${summary.regionCount} box${summary.regionCount === 1 ? '' : 'es'} for ${summary.gameName}. Live CV worker will use them on the next session.`,
        'success',
      );
      await loadTemplates(gameId);
    } catch (error) {
      const message = messageOf(error);
      setSaveError(message);
      toast(message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const draftRectStyle = dragRect
    ? (() => {
        const left = Math.min(dragRect.x0, dragRect.x1);
        const top = Math.min(dragRect.y0, dragRect.y1);
        const width = Math.abs(dragRect.x1 - dragRect.x0);
        const height = Math.abs(dragRect.y1 - dragRect.y0);
        return { left: `${left * 100}%`, top: `${top * 100}%`, width: `${width * 100}%`, height: `${height * 100}%` };
      })()
    : null;

  return (
    <div className="gm">
      <Panel
        eyebrow="OWNER LAB · VISUAL OCR TEMPLATES"
        title="AI Game Mapper"
        subtitle="Map visual stat boxes onto existing configured games with no code changes. Draw boxes on a screenshot or a Live Sandbox frame, save percentage coordinates, and the Python CV worker scores that game on its next session. Games and formats are never created or changed here."
        actions={<StatusPill tone="violet">OWNER ONLY</StatusPill>}
        className="gm-head-panel"
      >
        <div className="gm-notices">
          {!backendReady && (
            <div className="gm-callout is-warn" role="status">
              <AlertTriangle size={15} aria-hidden="true" />
              <div>
                <strong>Live backend not configured.</strong>
                <span>
                  AI Game Mapper saves templates to Supabase <code>game_ocr_templates</code>. Add{' '}
                  <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_PUBLISHABLE_KEY</code> to load and save templates.
                </span>
              </div>
            </div>
          )}
          {backendReady && !signedIn && (
            <div className="gm-callout is-warn" role="status">
              <Lock size={15} aria-hidden="true" />
              <div>
                <strong>Owner sign-in required to save.</strong>
                <span>
                  You can prepare boxes now, but <em>Save &amp; Activate</em> runs the Owner-only RPC{' '}
                  <code>owner_save_ocr_template</code>. Sign in with an active Owner account to activate a template.
                </span>
              </div>
            </div>
          )}
          {backendReady && signedIn && backend.profile && !profileIsOwner && (
            <div className="gm-callout is-bad" role="alert">
              <AlertTriangle size={15} aria-hidden="true" />
              <div>
                <strong>This account is not an active Owner.</strong>
                <span>
                  Signed in as <code>{backend.profile.username || backend.profile.id}</code> ({backend.profile.role}/
                  {backend.profile.staff_status}). The server rejects template saves without the Owner role.
                </span>
              </div>
            </div>
          )}
          <div className="gm-lock-note">
            <Lock size={12} aria-hidden="true" /> Existing games only · every save writes an immutable audit row
            (<code>OCR_TEMPLATE_SAVED</code>) · no game or format is created, edited or deleted.
          </div>
        </div>
      </Panel>

      <div className="gm-grid">
        <section className="glass-panel gm-panel gm-canvas-panel" aria-labelledby="gm-step-frame">
          <div className="gm-panel-head">
            <div>
              <span className="eyebrow">STEP 1 · GAME + SAMPLE FRAME</span>
              <h3 id="gm-step-frame">Pick an existing game and load a screenshot</h3>
            </div>
            <StatusPill tone={game ? 'cyan' : 'amber'}>{game ? game.name : 'NO GAME'}</StatusPill>
          </div>

          <div className="gm-source-row">
            <label className="adm-field gm-field" htmlFor="gm-game">
              <span className="field-label">GAME TITLE (EXISTING GAMES ONLY)</span>
              <div className="select-wrap">
                <select
                  id="gm-game"
                  className="field-input field-select"
                  value={gameId}
                  onChange={(event) => setGameId(event.target.value)}
                  disabled={games.length === 0}
                >
                  {games.length === 0 && <option value="">No configured games</option>}
                  {games.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name} · {item.id}
                    </option>
                  ))}
                </select>
              </div>
            </label>
            <div className="gm-frame-actions">
              <input
                ref={fileInputRef}
                id="gm-upload"
                className="gm-file-input"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  handleFile(event.target.files?.[0] ?? null);
                  event.target.value = '';
                }}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => fileInputRef.current?.click()}>
                <Upload size={14} aria-hidden="true" /> Upload Screenshot
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={handleGrabFrame}>
                <Camera size={14} aria-hidden="true" /> Grab Frame from Live Sandbox
              </button>
            </div>
          </div>
          <p className="gm-hint">
            Frames come from a PNG/JPEG/WebP upload or the latest P1/P2 frame captured in <strong>AI Stream Sandbox</strong>{' '}
            (localStorage key <code>{VISION_SANDBOX_FRAME_KEY}</code>). Percentage boxes are resolution-independent.
          </p>
          {imageError && (
            <p className="gm-inline-error" role="alert">
              <AlertTriangle size={13} aria-hidden="true" /> {imageError}
            </p>
          )}
          {image && (
            <div className="gm-frame-meta">
              <span>
                <strong>{image.name}</strong>
              </span>
              <span>
                {image.width} × {image.height}px
              </span>
              <span>{image.source === 'live_sandbox' ? 'Live Sandbox frame' : 'Uploaded screenshot'}</span>
              {image.capturedForGame && <span>Captured for {image.capturedForGame}</span>}
              {image.capturedForGame && gameId && image.capturedForGame !== gameId && (
                <em className="gm-warn-text">Captured for {image.capturedForGame}; saving on {gameId}.</em>
              )}
            </div>
          )}

          <div className="gm-tool-row">
            <label className="gm-tool" htmlFor="gm-draft-metric">
              <span>Metric Type</span>
              <select
                id="gm-draft-metric"
                className="field-input field-select gm-mini-select"
                value={draftMetric}
                onChange={(event) => {
                  const metric = event.target.value as MetricKey;
                  setDraftMetric(metric);
                  if (metric === 'match_end') setDraftScan('live');
                }}
              >
                {METRICS.map((metric) => (
                  <option key={metric.key} value={metric.key}>
                    {metric.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="gm-tool" htmlFor="gm-draft-anchor">
              <span>Anchor Mode</span>
              <select
                id="gm-draft-anchor"
                className="field-input field-select gm-mini-select"
                value={draftAnchor}
                onChange={(event) => setDraftAnchor(event.target.value as AnchorKey)}
              >
                {ANCHORS.map((anchor) => (
                  <option key={anchor.key} value={anchor.key}>
                    {anchor.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="gm-tool" htmlFor="gm-draft-scan">
              <span>Scan Mode</span>
              <select
                id="gm-draft-scan"
                className="field-input field-select gm-mini-select"
                value={draftMetric === 'match_end' ? 'live' : draftScan}
                onChange={(event) => setDraftScan(event.target.value as ScanKey)}
                disabled={draftMetric === 'match_end'}
              >
                {SCANS.map((scan) => (
                  <option key={scan.key} value={scan.key}>
                    {scan.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className={`btn btn-primary btn-sm gm-add-btn ${drawingArmed ? 'is-armed' : ''}`}
              onClick={armDraw}
              disabled={!image}
              aria-pressed={drawingArmed}
            >
              {drawingArmed ? <Crosshair size={14} aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
              {drawingArmed ? 'Drawing… click + drag' : '+ Add Stat Box'}
            </button>
          </div>
          <p className="gm-hint">
            {ANCHORS.find((anchor) => anchor.key === draftAnchor)?.hint}{' '}
            {draftMetric === 'match_end'
              ? 'Match End Trigger boxes always read on the Live HUD scan and fire the end-screen burst when OCR sees text in the box.'
              : SCANS.find((scan) => scan.key === draftScan)?.hint}
          </p>

          {image ? (
            <div
              ref={stageRef}
              className={`gm-stage ${drawingArmed ? 'is-drawing' : ''}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={() => {
                dragStartRef.current = null;
                setDragRect(null);
              }}
            >
              <img ref={imgRef} src={image.dataUrl} alt={`Gameplay sample for ${game?.name ?? gameId}`} draggable={false} />
              <svg className="gm-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                {boxes.map((box) => (
                  <rect
                    key={box.id}
                    x={box.x * 100}
                    y={box.y * 100}
                    width={box.w * 100}
                    height={box.h * 100}
                    className={`gm-rect ${box.id === selectedBoxId ? 'is-selected' : ''} metric-${box.metric}`}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
              </svg>
              {boxes.map((box) => (
                <button
                  key={`${box.id}-label`}
                  type="button"
                  className={`gm-box-tag ${box.id === selectedBoxId ? 'is-selected' : ''} metric-${box.metric}`}
                  style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%` }}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedBoxId(box.id);
                    setDrawingArmed(false);
                    setDrawHint('');
                  }}
                  title={`${box.label} · ${pct(box.x)}, ${pct(box.y)} · ${pct(box.w)} × ${pct(box.h)}`}
                >
                  {box.label} · {pct(box.w)}×{pct(box.h)}
                </button>
              ))}
              {draftRectStyle && <div className="gm-draft-rect" style={draftRectStyle} aria-hidden="true" />}
              {drawingArmed && (
                <div className="gm-draw-banner" role="status">
                  <MousePointer2 size={13} aria-hidden="true" /> Click + drag on the image to draw a{' '}
                  <strong>{metricLabel(draftMetric)}</strong> box · Esc cancels
                </div>
              )}
            </div>
          ) : (
            <div className="gm-stage-empty">
              <Layers size={26} aria-hidden="true" />
              <strong>No sample frame loaded</strong>
              <span>Upload a gameplay/scoreboard screenshot or grab the latest frame from the Live Sandbox.</span>
            </div>
          )}
          {drawHint && (
            <p className="gm-hint is-live" role="status">
              <MousePointer2 size={12} aria-hidden="true" /> {drawHint}
            </p>
          )}
          {boxes.length > 0 && (
            <div className="gm-stage-foot">
              <span>
                {boxes.length} stat box{boxes.length === 1 ? '' : 'es'} drawn · click a box on the image to edit it
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={clearBoxes}>
                Clear all boxes
              </button>
            </div>
          )}
        </section>

        <aside className="gm-side">
          <section className="glass-panel gm-panel" aria-labelledby="gm-step-boxes">
            <div className="gm-panel-head">
              <div>
                <span className="eyebrow">STEP 2 · STAT BOXES + SAVE</span>
                <h3 id="gm-step-boxes">Drawn boxes</h3>
              </div>
              <StatusPill tone={boxes.length > 0 ? 'emerald' : 'amber'}>
                {boxes.length} BOX{boxes.length === 1 ? '' : 'ES'}
              </StatusPill>
            </div>

            {boxes.length === 0 ? (
              <p className="gm-empty">
                Press <strong>+ Add Stat Box</strong>, then click and drag a rectangle around the score/value on the image.
              </p>
            ) : (
              <ul className="gm-box-list">
                {boxes.map((box, index) => (
                  <li key={box.id}>
                    <button
                      type="button"
                      className={`gm-box-item ${box.id === selectedBoxId ? 'is-selected' : ''}`}
                      onClick={() => {
                        setSelectedBoxId(box.id);
                        setDrawingArmed(false);
                      }}
                    >
                      <span className="gm-box-index">#{index + 1}</span>
                      <span className="gm-box-main">
                        <strong>{box.label || metricLabel(box.metric)}</strong>
                        <em>
                          {metricLabel(box.metric)} · {box.anchor === 'fixed' ? 'Fixed Screen Zone' : 'Gamertag Row-Locked'} ·{' '}
                          {box.scan === 'live' ? 'Live HUD' : 'Scoreboard / End'} · {box.metric === 'match_end' ? 'presence' : 'int'}
                        </em>
                        <code>
                          x {pct(box.x)} · y {pct(box.y)} · w {pct(box.w)} · h {pct(box.h)}
                        </code>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="gm-icon-btn"
                      onClick={() => removeBox(box.id)}
                      aria-label={`Delete ${box.label || metricLabel(box.metric)} box`}
                      title="Delete box"
                    >
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {selectedBox && (
              <div className="gm-editor">
                <span className="eyebrow">
                  <Crosshair size={11} aria-hidden="true" /> EDIT SELECTED BOX
                </span>
                <div className="gm-editor-grid">
                  <label className="gm-tool" htmlFor="gm-edit-label">
                    <span>Label</span>
                    <input
                      id="gm-edit-label"
                      className="field-input"
                      value={selectedBox.label}
                      maxLength={48}
                      onChange={(event) => updateSelected({ label: event.target.value })}
                    />
                  </label>
                  <label className="gm-tool" htmlFor="gm-edit-metric">
                    <span>Metric Type</span>
                    <select
                      id="gm-edit-metric"
                      className="field-input field-select gm-mini-select"
                      value={selectedBox.metric}
                      onChange={(event) => updateSelected({ metric: event.target.value as MetricKey })}
                    >
                      {METRIC_KEYS.has(selectedBox.metric) ? null : <option value={selectedBox.metric}>{selectedBox.metric}</option>}
                      {METRICS.map((metric) => (
                        <option key={metric.key} value={metric.key}>
                          {metric.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="gm-tool" htmlFor="gm-edit-anchor">
                    <span>Anchor Mode</span>
                    <select
                      id="gm-edit-anchor"
                      className="field-input field-select gm-mini-select"
                      value={selectedBox.anchor}
                      onChange={(event) => updateSelected({ anchor: event.target.value as AnchorKey })}
                    >
                      {ANCHOR_KEYS.has(selectedBox.anchor) ? null : <option value={selectedBox.anchor}>{selectedBox.anchor}</option>}
                      {ANCHORS.map((anchor) => (
                        <option key={anchor.key} value={anchor.key}>
                          {anchor.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="gm-tool" htmlFor="gm-edit-scan">
                    <span>Scan Mode</span>
                    <select
                      id="gm-edit-scan"
                      className="field-input field-select gm-mini-select"
                      value={selectedBox.metric === 'match_end' ? 'live' : selectedBox.scan}
                      onChange={(event) => updateSelected({ scan: event.target.value as ScanKey })}
                      disabled={selectedBox.metric === 'match_end'}
                    >
                      {SCAN_KEYS.has(selectedBox.scan) ? null : <option value={selectedBox.scan}>{selectedBox.scan}</option>}
                      {SCANS.map((scan) => (
                        <option key={scan.key} value={scan.key}>
                          {scan.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <div className="gm-editor-foot">
                  <span>
                    Percent coordinates: <code>x {pct(selectedBox.x)}</code> <code>y {pct(selectedBox.y)}</code>{' '}
                    <code>w {pct(selectedBox.w)}</code> <code>h {pct(selectedBox.h)}</code>
                  </span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => removeBox(selectedBox.id)}>
                    <Trash2 size={13} aria-hidden="true" /> Delete box
                  </button>
                </div>
              </div>
            )}

            <div className="gm-save-box">
              <label className="gm-tool" htmlFor="gm-reason">
                <span>Audit reason (optional)</span>
                <input
                  id="gm-reason"
                  className="field-input"
                  value={reason}
                  maxLength={200}
                  placeholder={
                    game ? `AI Game Mapper: saved visual bounding boxes for ${game.name} (${game.id})` : 'Why are you saving this template?'
                  }
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
              <button type="button" className="btn btn-primary gm-save-btn" onClick={() => void handleSave()} disabled={!canSave}>
                {saving ? <Loader2 size={15} className="spin" aria-hidden="true" /> : <Save size={15} aria-hidden="true" />}
                {saving ? 'Saving & activating…' : 'Save & Activate'}
              </button>
              {!canSave && !saving && (
                <span className="gm-save-hint">
                  {boxes.length === 0
                    ? 'Draw at least one stat box.'
                    : !image
                      ? 'Load a screenshot or sandbox frame.'
                      : !backendReady
                        ? 'Connect Supabase to save.'
                        : !signedIn
                          ? 'Sign in as an active Owner to save.'
                          : 'Saving is unavailable right now.'}
                </span>
              )}
              {saveError && (
                <p className="gm-inline-error" role="alert">
                  <AlertTriangle size={13} aria-hidden="true" /> {saveError}
                </p>
              )}
              {saved && (
                <div className="gm-saved-card" role="status">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <div>
                    <strong>
                      Saved &amp; activated for {saved.gameName} · {saved.regionCount} box{saved.regionCount === 1 ? '' : 'es'}
                    </strong>
                    <span>
                      {saved.saved.map((row) => `${row.name} v${row.version} (${row.hudType || 'template'}, ${row.regionCount} box${row.regionCount === 1 ? '' : 'es'})`).join(' · ') ||
                        'Templates updated.'}
                    </span>
                    <em>
                      No game or format was changed. Python CV worker loads the active row on its next session.
                      {saved.auditLogId ? ` Audit row #${saved.auditLogId}.` : ''}
                    </em>
                  </div>
                </div>
              )}
            </div>
          </section>

          <section className="glass-panel gm-panel" aria-labelledby="gm-active-templates">
            <div className="gm-panel-head">
              <div>
                <span className="eyebrow">ACTIVE TEMPLATES · EXISTING GAME</span>
                <h3 id="gm-active-templates">{game ? game.name : 'Select a game'}</h3>
              </div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => void loadTemplates(gameId)}
                disabled={!backendReady || !signedIn || templatesLoading}
              >
                {templatesLoading ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <RefreshCw size={13} aria-hidden="true" />}{' '}
                Refresh
              </button>
            </div>
            {!backendReady || !signedIn ? (
              <p className="gm-empty">Sign in with the live backend to list active OCR templates for this game.</p>
            ) : templatesLoading && templates.length === 0 ? (
              <p className="gm-empty">
                <Loader2 size={13} className="spin" aria-hidden="true" /> Loading active templates…
              </p>
            ) : templatesError ? (
              <p className="gm-inline-error" role="alert">
                <AlertTriangle size={13} aria-hidden="true" /> {templatesError}
              </p>
            ) : templates.length === 0 ? (
              <p className="gm-empty">
                No active OCR template rows for {game?.name ?? 'this game'} yet. Draw boxes above and press{' '}
                <strong>Save &amp; Activate</strong>.
              </p>
            ) : (
              <ul className="gm-template-list">
                {templates.map((template) => {
                  const mapper = template.name.startsWith('vanta-mapper');
                  return (
                    <li key={template.id} className={mapper ? 'is-mapper' : ''}>
                      <div className="gm-template-head">
                        <span className="gm-template-kind">
                          {mapper ? <Crosshair size={11} aria-hidden="true" /> : <ScanLine size={11} aria-hidden="true" />}
                          {mapper ? 'MAPPER' : 'PLATFORM'}
                        </span>
                        <strong>{template.name}</strong>
                        <em>v{template.version}</em>
                      </div>
                      <span className="gm-template-sub">
                        {template.hud_type} · {regionCount(template.regions)} region{regionCount(template.regions) === 1 ? '' : 's'}
                        {regionFields(template.regions).length > 0 ? ` · ${regionFields(template.regions).join(', ')}` : ''}
                      </span>
                      {(template.updated_at || template.created_at) && (
                        <span className="gm-template-time">
                          Updated {formatDateTime(new Date(template.updated_at || template.created_at || Date.now()).getTime())}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="gm-hint">
              Saving a live or scoreboard template supersedes the previous active row for that scan group, keeps the bundled
              game profile/banner metadata, increments the version and writes the audit log.
            </p>
          </section>
        </aside>
      </div>
    </div>
  );
}
