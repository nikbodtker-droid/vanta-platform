"""Module B — CV & OCR engine for the AI Vision Worker.

Stack: OpenCV (crop, 2x–3x cubic upscaling, grayscale, adaptive threshold),
PaddleOCR (through :mod:`ocr_readers`, lazy loaded), RapidFuzz (gamertag row
locking), an optional YOLOv8 HUD detector (``ultralytics``, lazy loaded), and a
60 FPS / 15-second RAM ring buffer with 2-second rewind bursts.

The worker only reads the Twitch HLS video.  It never touches an in-game API.
"""

from __future__ import annotations

import base64
import binascii
import difflib
import json
import logging
import math
import os
import re
import threading
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Iterator, Mapping, Protocol, Sequence

import cv2
import numpy as np

from hardware import device_label, resolve_use_gpu
from ocr_readers import PaddleOCREngine, crop_normalized, preprocess_image, run_ocr
from vision_templates import (
    CUMULATIVE_FIELDS,
    VisionProfile,
    compile_patterns,
)

try:  # RapidFuzz is in requirements.txt; the fallback keeps minimal test envs usable.
    from rapidfuzz import fuzz as _rf_fuzz
except Exception:  # pragma: no cover - optional import
    _rf_fuzz = None

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Small geometry / text helpers
# ---------------------------------------------------------------------------
def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, float(value)))


@dataclass(frozen=True)
class ROI:
    """Normalized region of interest (0.0–1.0 of frame width / height)."""

    x: float
    y: float
    w: float
    h: float

    @classmethod
    def from_dict(cls, data: Mapping[str, Any] | "ROI") -> "ROI":
        if isinstance(data, ROI):
            return data
        return cls(
            x=float(data.get("x", 0.0)),
            y=float(data.get("y", 0.0)),
            w=float(data.get("w", 0.0) or data.get("width", 0.0)),
            h=float(data.get("h", 0.0) or data.get("height", 0.0)),
        )

    def to_dict(self) -> dict[str, float]:
        return {"x": self.x, "y": self.y, "w": self.w, "h": self.h}

    def crop(self, frame: np.ndarray) -> np.ndarray:
        if frame is None or getattr(frame, "size", 0) == 0:
            raise ValueError("Cannot crop an empty frame")
        height, width = frame.shape[:2]
        x1 = int(round(max(0.0, min(1.0, self.x)) * width))
        y1 = int(round(max(0.0, min(1.0, self.y)) * height))
        x2 = int(round(max(0.0, min(1.0, self.x + self.w)) * width))
        y2 = int(round(max(0.0, min(1.0, self.y + self.h)) * height))
        x2 = max(x1 + 1, min(width, x2))
        y2 = max(y1 + 1, min(height, y2))
        if x2 <= x1 or y2 <= y1:
            raise ValueError("ROI is empty after clamping to the frame")
        return frame[y1:y2, x1:x2]


@dataclass(frozen=True)
class BBox:
    """Normalized bounding box (x1, y1, x2, y2 in 0.0–1.0)."""

    x1: float
    y1: float
    x2: float
    y2: float

    @property
    def w(self) -> float:
        return max(0.0, self.x2 - self.x1)

    @property
    def h(self) -> float:
        return max(0.0, self.y2 - self.y1)

    @property
    def cx(self) -> float:
        return (self.x1 + self.x2) / 2.0

    @property
    def cy(self) -> float:
        return (self.y1 + self.y2) / 2.0

    def union(self, other: "BBox") -> "BBox":
        return BBox(
            min(self.x1, other.x1), min(self.y1, other.y1),
            max(self.x2, other.x2), max(self.y2, other.y2),
        )


@dataclass
class OcrBlock:
    """One OCR text box.  Coordinates are normalized to the image given to OCR."""

    text: str
    confidence: float
    bbox: BBox

    @classmethod
    def from_pixels(
        cls, text: str, confidence: float, x1: float, y1: float, x2: float, y2: float,
        frame_width: float, frame_height: float,
    ) -> "OcrBlock":
        """Build a normalized block from absolute pixels (any resolution)."""
        width = float(frame_width or 1.0)
        height = float(frame_height or 1.0)
        return cls(
            text=str(text).strip(),
            confidence=float(confidence),
            bbox=BBox(
                _clamp(x1 / width), _clamp(y1 / height),
                _clamp(x2 / width), _clamp(y2 / height),
            ),
        )


@dataclass
class Detection:
    """One object detector box (YOLOv8) normalized to the full frame."""

    label: str
    confidence: float
    bbox: BBox

    def normalized_label(self) -> str:
        return re.sub(r"[^a-z0-9]+", "_", self.label.strip().lower()).strip("_")


@dataclass
class FrameAnalysis:
    """What the vision pipeline saw in one sampled frame."""

    flags: dict[str, bool] = field(default_factory=dict)
    live: dict[str, Any] = field(default_factory=dict)
    scoreboard: dict[str, Any] = field(default_factory=dict)
    summary: dict[str, Any] = field(default_factory=dict)
    scorebug: dict[str, Any] | None = None
    outcome: str | None = None
    trigger_burst: bool = False
    trigger_kind: str | None = None
    anchors_used: dict[str, str] = field(default_factory=dict)
    # Per-field OCR confidence (0..1) for the values read in this frame.
    confidences: dict[str, float] = field(default_factory=dict)
    # Part 4: OCR text boxes in full-frame normalized coordinates (for the
    # Staff Console AI Stream Sandbox overlay and AI Game Mapper).
    boxes: list[dict[str, Any]] = field(default_factory=list)
    frame_size: dict[str, int] = field(default_factory=dict)
    matched_banners: list[str] = field(default_factory=list)
    detections: list[str] = field(default_factory=list)
    mode: str = "normal"
    burst_kind: str | None = None
    team_squad: dict[str, Any] | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "flags": dict(self.flags),
            "live": dict(self.live),
            "scoreboard": dict(self.scoreboard),
            "summary": dict(self.summary),
            "scorebug": dict(self.scorebug) if self.scorebug else None,
            "outcome": self.outcome,
            "trigger_burst": self.trigger_burst,
            "trigger_kind": self.trigger_kind,
            "anchors_used": dict(self.anchors_used),
            "confidences": dict(self.confidences),
            "boxes": [dict(box) for box in self.boxes],
            "frame_size": dict(self.frame_size),
            "matched_banners": list(self.matched_banners),
            "detections": list(self.detections),
            "mode": self.mode,
            "burst_kind": self.burst_kind,
            "team_squad": dict(self.team_squad) if self.team_squad else None,
        }


# ---------------------------------------------------------------------------
# Preprocessing: crop → 2x–3x bicubic upscale → grayscale → adaptive threshold
# ---------------------------------------------------------------------------
def preprocess_crop(crop: np.ndarray, options: Mapping[str, Any] | None = None) -> np.ndarray:
    """Prepare a 720p ROI for PaddleOCR.

    The crop is upscaled 2x–3x with bicubic interpolation, converted to
    grayscale and binarised with adaptive thresholding.  Region templates may
    override the scale (clamped to 2.0–3.0) or the threshold mode.
    """
    if crop is None or getattr(crop, "size", 0) == 0:
        raise ValueError("Cannot preprocess an empty crop")
    opts = dict(options or {})
    raw_scale = opts.get("scale", opts.get("upscale", 3.0))
    try:
        scale = float(raw_scale)
    except (TypeError, ValueError):
        scale = 3.0
    if not math.isfinite(scale):
        scale = 3.0
    scale = _clamp(scale, 2.0, 3.0)
    threshold = opts.get("threshold", "adaptive")
    if threshold is None:
        threshold = "adaptive"
    return preprocess_image(
        crop,
        {
            "upscale": scale,
            "grayscale": True,
            "threshold": threshold,
            "invert": bool(opts.get("invert", False)),
            "denoise": bool(opts.get("denoise", False)),
            "clahe": bool(opts.get("clahe", False)),
        },
    )


# ---------------------------------------------------------------------------
# OCR adapters
# ---------------------------------------------------------------------------
class VisionOcrEngine(Protocol):
    def read(self, image_bgr: np.ndarray, roi_id: str | None = None) -> list[OcrBlock]:  # pragma: no cover
        ...


class PaddleVisionOcr:
    """PaddleOCR adapter (local, lazy loaded).  Coordinates are normalized."""

    def __init__(self, languages: Sequence[str] | None = None, gpu: bool | None = None) -> None:
        self.languages = list(languages or ["en"])
        self.gpu = resolve_use_gpu(gpu)
        self.device = device_label(self.gpu)
        self._engine = PaddleOCREngine(languages=self.languages, gpu=self.gpu)

    def read(self, image_bgr: np.ndarray, roi_id: str | None = None) -> list[OcrBlock]:
        tokens = run_ocr(self._engine, image_bgr)
        height, width = image_bgr.shape[:2]
        blocks: list[OcrBlock] = []
        for token in tokens:
            text = str(token.text or "").strip()
            if not text:
                continue
            blocks.append(
                OcrBlock.from_pixels(
                    text, float(token.confidence), float(token.x1), float(token.y1),
                    float(token.x2), float(token.y2), width, height,
                )
            )
        return blocks


class ObjectDetector(Protocol):
    def detect(self, frame_bgr: np.ndarray) -> list[Detection]:  # pragma: no cover
        ...


class YoloV8Detector:
    """YOLOv8 HUD detector (``ultralytics``) loaded from local weights.

    A stock COCO checkpoint does not know HUD classes, so the detector is only
    switched on when ``VISION_YOLO_MODEL`` points at a HUD-trained ``.pt`` file
    (for example ``skull``, ``crosshair``, ``scoreboard``, ``summary``,
    ``spectating``).  When the model is missing or inference fails the pipeline
    silently falls back to the template boxes.
    """

    def __init__(
        self,
        model_path: str,
        *,
        confidence: float = 0.35,
        enabled: bool = True,
        gpu: bool | None = None,
    ) -> None:
        self.model_path = model_path
        self.confidence = float(confidence)
        self.enabled = bool(enabled and model_path)
        self.gpu = resolve_use_gpu(gpu)
        self.device = "cuda" if self.gpu else "cpu"
        self.device_label = device_label(self.gpu)
        self._model: Any = None
        self._lock = threading.Lock()
        self.error: str | None = None
        self.available = False

    def _ensure_model(self) -> None:
        if self._model is not None:
            return
        with self._lock:
            if self._model is not None:
                return
            try:
                from ultralytics import YOLO  # type: ignore
            except Exception as exc:  # pragma: no cover - optional dependency
                raise RuntimeError(f"ultralytics is not installed: {exc}") from exc
            self._model = YOLO(self.model_path)
            logger.info("YOLOv8 active device: %s (%s)", self.device_label, self.model_path)

    def _predict(self, frame_bgr: np.ndarray) -> Any:
        return self._model.predict(
            frame_bgr,
            conf=self.confidence,
            device=self.device,
            verbose=False,
        )

    def detect(self, frame_bgr: np.ndarray) -> list[Detection]:
        if not self.enabled or frame_bgr is None or getattr(frame_bgr, "size", 0) == 0:
            return []
        try:
            self._ensure_model()
            try:
                results = self._predict(frame_bgr)
            except Exception as gpu_exc:  # pragma: no cover - CUDA runtime failure
                if not self.gpu:
                    raise
                logger.warning(
                    "YOLOv8 CUDA inference failed (%s); falling back to CPU Fallback.", gpu_exc
                )
                self.gpu = False
                self.device = "cpu"
                self.device_label = device_label(False)
                results = self._predict(frame_bgr)
        except Exception as exc:  # pragma: no cover - optional runtime
            if self.error is None:
                logger.warning("YOLOv8 detector unavailable (%s); using template boxes.", exc)
            self.error = str(exc)
            self.available = False
            return []
        height, width = frame_bgr.shape[:2]
        names = getattr(self._model, "names", {}) or {}
        detections: list[Detection] = []
        try:
            for result in results or []:
                boxes = getattr(result, "boxes", None)
                if boxes is None:
                    continue
                result_names = getattr(result, "names", None) or names
                for box in boxes:
                    cls_id = int(box.cls[0]) if getattr(box, "cls", None) is not None else 0
                    label = result_names.get(cls_id, str(cls_id)) if isinstance(result_names, dict) else str(cls_id)
                    xyxy = [float(v) for v in box.xyxy[0].tolist()]
                    conf = float(box.conf[0]) if getattr(box, "conf", None) is not None else 0.0
                    detections.append(
                        Detection(
                            label=str(label),
                            confidence=conf,
                            bbox=BBox(
                                _clamp(xyxy[0] / width), _clamp(xyxy[1] / height),
                                _clamp(xyxy[2] / width), _clamp(xyxy[3] / height),
                            ),
                        )
                    )
            self.available = True
            self.error = None
        except Exception as exc:  # pragma: no cover - optional runtime
            self.error = str(exc)
            self.available = False
            logger.warning("YOLOv8 result parsing failed: %s", exc)
            return []
        return detections


# ---------------------------------------------------------------------------
# Parsing helpers
# ---------------------------------------------------------------------------
_INT_RE = re.compile(r"^\s*#?\s*(\d{1,3}(?:,\d{3})+|\d{1,7})\s*$")
_ORDINAL_RE = re.compile(r"^\s*(?:#|NO\.?\s*)?(\d{1,3})(?:\s*(?:ST|ND|RD|TH))?\s*$", re.IGNORECASE)
_TIER_RE = re.compile(r"^\s*(?:TIER\s*)?(\d{1,3})\s*$", re.IGNORECASE)
_CLOCK_RE = re.compile(r"^\s*(\d{1,2}):(\d{2})\s*$")
_CLAN_TAG_RE = re.compile(r"\[[^\]]*\]")


def normalize_ocr_text(text: Any) -> str:
    """Uppercase and collapse whitespace for banner regex matching."""
    return " ".join(str(text or "").upper().split())


def strip_clan_tags(text: Any) -> str:
    """Remove ``[CLAN]``-style tags from an observed gamertag."""
    cleaned = _CLAN_TAG_RE.sub(" ", str(text or ""))
    return " ".join(cleaned.split())


def normalize_gamertag_text(text: Any) -> str:
    """Clan tags removed, case folded, punctuation/spaces removed."""
    stripped = strip_clan_tags(text)
    return "".join(ch for ch in stripped.casefold() if ch.isalnum())


def gamertag_similarity(observed: Any, expected: Any) -> float:
    """0–100 similarity between an OCR gamertag and the registered tag.

    Uses RapidFuzz ``fuzz.ratio`` on clan-stripped, alphanumeric-lowercase text.
    """
    left = normalize_gamertag_text(observed)
    right = normalize_gamertag_text(expected)
    if not left or not right:
        return 0.0
    if _rf_fuzz is not None:
        return float(_rf_fuzz.ratio(left, right))
    return float(difflib.SequenceMatcher(None, left, right).ratio() * 100.0)


def parse_stat_value(text: Any, parser: str = "int") -> Any | None:
    """Parse one OCR cell/label.  Returns ``None`` when the text is not a value."""
    raw = " ".join(str(text or "").split())
    if not raw:
        return None
    key = (parser or "int").strip().lower()
    if key in {"int", "integer", "number"}:
        match = _INT_RE.match(raw)
        return int(match.group(1).replace(",", "")) if match else None
    if key in {"ordinal", "placement", "rank", "ordinal_or_int"}:
        match = _ORDINAL_RE.match(raw)
        return int(match.group(1)) if match else None
    if key in {"tier", "weapon_tier"}:
        match = _TIER_RE.match(raw)
        return int(match.group(1)) if match else None
    if key == "clock":
        match = _CLOCK_RE.match(raw)
        if not match:
            return None
        minutes, seconds = int(match.group(1)), match.group(2)
        if int(seconds) >= 60:
            return None
        return f"{minutes}:{seconds}"
    if key == "text":
        return raw
    return None


def _parse_regex_group(group: str, parser: str) -> Any | None:
    key = (parser or "int").strip().lower()
    if key in {"int", "integer", "number", "tier", "weapon_tier"}:
        match = re.search(r"-?\d+", group)
        return int(match.group(0)) if match else None
    if key in {"ordinal", "placement", "rank", "ordinal_or_int"}:
        parsed = parse_stat_value(group, "ordinal")
        if parsed is not None:
            return parsed
        match = re.search(r"\d+", group)
        return int(match.group(0)) if match else None
    return parse_stat_value(group, key)


def parse_live_value(texts: Sequence[str], region: Mapping[str, Any]) -> Any | None:
    """Apply a live-counter region's regex (or parser) to OCR texts."""
    parser = str(region.get("parser") or "int")
    regex = region.get("regex")
    ordered = sorted([str(t) for t in texts if str(t).strip()])
    if regex:
        joined = normalize_ocr_text(" ".join(ordered))
        match = re.search(str(regex), joined, re.IGNORECASE)
        if not match:
            return None
        groups = [g for g in match.groups() if g is not None] if match.groups() else [match.group(0)]
        for group in groups:
            parsed = _parse_regex_group(group, parser)
            if parsed is not None:
                return parsed
        return None
    for text in ordered:
        parsed = parse_stat_value(text, parser)
        if parsed is not None:
            return parsed
    return parse_stat_value(" ".join(ordered), parser)


def classify_banner_texts(
    texts: Sequence[str],
    compiled: Mapping[str, Sequence[re.Pattern[str]]],
) -> set[str]:
    """Return the banner classes (victory, defeat, spectating, ...) that matched."""
    normalized = [normalize_ocr_text(text) for text in texts if str(text).strip()]
    matched: set[str] = set()
    for key, patterns in compiled.items():
        for pattern in patterns:
            if any(pattern.search(text) for text in normalized):
                matched.add(key)
                break
    return matched


# ---------------------------------------------------------------------------
# Gamertag-anchored row locking (RapidFuzz)
# ---------------------------------------------------------------------------
@dataclass
class RowLock:
    """The OCR row locked onto the player's gamertag."""

    gamertag: str
    observed_text: str
    similarity: float
    anchor: OcrBlock
    row_bbox: BBox
    row_blocks: list[OcrBlock]
    y_center: float


def _same_row(block: OcrBlock, anchor: OcrBlock, tolerance: float) -> bool:
    if abs(block.bbox.cy - anchor.bbox.cy) <= tolerance:
        return True
    overlap = min(block.bbox.y2, anchor.bbox.y2) - max(block.bbox.y1, anchor.bbox.y1)
    min_height = max(1e-6, min(block.bbox.h, anchor.bbox.h))
    return overlap / min_height >= 0.5


def _row_candidates(blocks: Sequence[OcrBlock], tolerance: float) -> Iterator[tuple[str, OcrBlock, OcrBlock]]:
    """Yield (merged_text, first_block, anchor_block) candidates for the gamertag."""
    ordered = sorted(blocks, key=lambda b: (b.bbox.cy, b.bbox.x1))
    for index, block in enumerate(ordered):
        yield block.text, block, block
        merged_text = block.text
        last = block
        for partner in ordered[index + 1:index + 3]:
            if abs(partner.bbox.cy - block.bbox.cy) > tolerance:
                continue
            gap = partner.bbox.x1 - last.bbox.x2
            if gap < -0.02 or gap > 0.2:
                continue
            merged_text = f"{merged_text} {partner.text}"
            yield merged_text, block, block
            last = partner


def find_gamertag_row(
    blocks: Sequence[OcrBlock],
    expected_gamertag: str,
    *,
    min_similarity: float = 85.0,
    row_tolerance: float = 0.022,
) -> RowLock | None:
    """Fuzzy-match the registered gamertag and lock onto its Y-axis row.

    Clan tags in ``[...]`` are stripped first.  The best candidate must reach
    ``min_similarity`` (default 85%, RapidFuzz ratio).  Every block whose
    vertical center or overlap sits on the matched row is returned for column
    reading.
    """
    usable = [b for b in blocks if str(b.text or "").strip() and normalize_gamertag_text(b.text)]
    if not usable or not str(expected_gamertag or "").strip():
        return None
    best: tuple[float, float, str, OcrBlock] | None = None
    for merged_text, first, _ in _row_candidates(usable, row_tolerance):
        score = gamertag_similarity(merged_text, expected_gamertag)
        if score <= 0:
            continue
        rank = (score, first.confidence)
        if best is None or rank > (best[0], best[1]):
            best = (score, first.confidence, merged_text, first)
    if best is None or best[0] + 1e-9 < float(min_similarity):
        return None
    score, _, observed_text, anchor = best
    row_blocks = [b for b in usable if _same_row(b, anchor, row_tolerance)]
    row_blocks.sort(key=lambda b: b.bbox.x1)
    row_bbox = row_blocks[0].bbox
    for block in row_blocks[1:]:
        row_bbox = row_bbox.union(block.bbox)
    return RowLock(
        gamertag=expected_gamertag,
        observed_text=observed_text,
        similarity=score,
        anchor=anchor,
        row_bbox=row_bbox,
        row_blocks=row_blocks,
        y_center=anchor.bbox.cy,
    )


def read_row_columns(
    lock: RowLock,
    columns: Sequence[Mapping[str, Any]],
    *,
    x_tolerance: float = 0.035,
) -> dict[str, Any]:
    """Read stat cells on the locked row using horizontal percentage offsets.

    Each column's ``x_pct`` is a percentage (0–100) of the full frame width, so
    the same template works at 720p, 1080p, 1440p and stretched 4:3 because all
    OCR boxes are normalized to the frame.
    """
    values: dict[str, Any] = {}
    for column in columns:
        field_name = str(column.get("field") or "").strip()
        if not field_name:
            continue
        try:
            x_pct = float(column.get("x_pct", float(column.get("x", 0.0)) * 100.0))
        except (TypeError, ValueError):
            continue
        target = x_pct / 100.0
        tolerance = float(column.get("tolerance", x_tolerance) or x_tolerance)
        parser = str(column.get("parser") or "int")
        candidates: list[tuple[float, float, Any]] = []
        for block in lock.row_blocks:
            distance = abs(block.bbox.cx - target)
            if distance > tolerance + 1e-9:
                continue
            value = parse_stat_value(block.text, parser)
            if value is None:
                continue
            candidates.append((distance, -block.confidence, value))
        if candidates:
            candidates.sort(key=lambda item: (item[0], item[1]))
            values[field_name] = candidates[0][2]
    return values


SQUAD_SUM_FIELDS = frozenset({"kills", "damage", "total_damage", "total_damage_dealt", "assists"})


def find_squad_gamertag_rows(
    blocks: Sequence[OcrBlock],
    gamertags: Sequence[str],
    *,
    min_similarity: float = 85.0,
    row_tolerance: float = 0.022,
) -> list[RowLock]:
    """Lock one scoreboard row for every registered squad member gamertag.

    Rows are de-duplicated by Y center so fuzzy OCR text cannot count the same
    player twice. The captain's tag is listed first by the caller and wins a tie.
    """
    locks: list[RowLock] = []
    seen_tags: set[str] = set()
    seen_rows: list[float] = []
    for raw_tag in gamertags or []:
        tag = str(raw_tag or "").strip()
        key = tag.lower()
        if not tag or key in seen_tags:
            continue
        seen_tags.add(key)
        lock = find_gamertag_row(blocks, tag, min_similarity=min_similarity, row_tolerance=row_tolerance)
        if lock is None:
            continue
        if any(abs(lock.y_center - y) <= row_tolerance for y in seen_rows):
            continue
        locks.append(lock)
        seen_rows.append(lock.y_center)
    return locks


def read_squad_rows(
    blocks: Sequence[OcrBlock],
    gamertags: Sequence[str],
    columns: Sequence[Mapping[str, Any]],
    *,
    min_similarity: float = 85.0,
    row_tolerance: float = 0.022,
    x_tolerance: float = 0.035,
) -> dict[str, Any]:
    """Read every registered squad member row and sum team totals.

    Kills, damage (tie-breakers) and assists are summed across all locked rows.
    Placement uses the best (lowest) value; other columns use the captain's row.
    """
    locks = find_squad_gamertag_rows(
        blocks,
        gamertags,
        min_similarity=min_similarity,
        row_tolerance=row_tolerance,
    )
    values: dict[str, Any] = {}
    rows: list[dict[str, Any]] = []
    for lock in locks:
        row_values = read_row_columns(lock, columns, x_tolerance=x_tolerance)
        rows.append({"gamertag": lock.gamertag, "observed_text": lock.observed_text, "similarity": lock.similarity, "values": row_values})
        for key, value in row_values.items():
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                values.setdefault(key, value)
                continue
            if key in SQUAD_SUM_FIELDS:
                values[key] = values.get(key, 0) + value
            elif key == "placement":
                values[key] = min(values[key], value) if key in values else value
            else:
                values.setdefault(key, value)
    matched = [lock.gamertag for lock in locks]
    matched_lower = {str(tag).strip().lower() for tag in matched}
    missing: list[str] = []
    seen_missing: set[str] = set()
    for raw_tag in gamertags or []:
        tag = str(raw_tag or "").strip()
        key = tag.lower()
        if not tag or key in matched_lower or key in seen_missing:
            continue
        seen_missing.add(key)
        missing.append(tag)
    return {
        "values": values,
        "rows": rows,
        "matched": matched,
        "missing": missing,
    }


def blocks_to_frame(blocks: Iterable[OcrBlock], roi: ROI) -> list[OcrBlock]:
    """Convert OCR blocks normalized to an ROI crop into frame-normalized blocks."""
    converted: list[OcrBlock] = []
    for block in blocks:
        b = block.bbox
        converted.append(
            OcrBlock(
                text=block.text,
                confidence=block.confidence,
                bbox=BBox(
                    _clamp(roi.x + b.x1 * roi.w), _clamp(roi.y + b.y1 * roi.h),
                    _clamp(roi.x + b.x2 * roi.w), _clamp(roi.y + b.y2 * roi.h),
                ),
            )
        )
    return converted


def expand_detection_roi(detection: Detection, pad_x: float, pad_y: float) -> ROI:
    """ROI centred on a YOLO anchor box, padded by normalized x/y margins."""
    box = detection.bbox
    x1 = _clamp(box.x1 - pad_x)
    y1 = _clamp(box.y1 - pad_y)
    x2 = _clamp(box.x2 + pad_x)
    y2 = _clamp(box.y2 + pad_y)
    if x2 - x1 < 1e-4 or y2 - y1 < 1e-4:
        return ROI(0.0, 0.0, 1.0, 1.0)
    return ROI(x1, y1, x2 - x1, y2 - y1)


# ---------------------------------------------------------------------------
# Vision pipeline
# ---------------------------------------------------------------------------
class VisionPipeline:
    """Per-stream OCR + detector pipeline driven by a :class:`VisionProfile`."""

    def __init__(
        self,
        profile: VisionProfile,
        ocr: VisionOcrEngine,
        detector: ObjectDetector | None = None,
        *,
        gamertag: str,
        team_gamertags: Sequence[str] | None = None,
        player_side: str = "left",
    ) -> None:
        self.profile = profile
        self.ocr = ocr
        self.detector = detector
        self.gamertag = str(gamertag or "").strip()
        tags: list[str] = []
        for raw in [self.gamertag, *(team_gamertags or [])]:
            tag = str(raw or "").strip()
            if tag and tag.lower() not in {existing.lower() for existing in tags}:
                tags.append(tag)
        self.team_gamertags = tags
        self.player_side = player_side if player_side in {"left", "right"} else "left"
        self._last_squad_read: dict[str, Any] | None = None
        self._banner_patterns = compile_patterns(profile.banner_patterns)
        self._last_conf: dict[str, float] = {}
        self._last_boxes: list[dict[str, Any]] = []
        self._mapper_row_lock: RowLock | None = None
        self._mapper_row_lock_loaded = False
        self._probe_specs: list[tuple[str, ROI, list[re.Pattern[str]], dict[str, Any]]] = []
        for region in profile.scoreboard_regions:
            probe = region.get("probe")
            if isinstance(probe, dict):
                patterns = compile_patterns({"probe": list(probe.get("patterns") or [])})["probe"]
                if patterns:
                    self._probe_specs.append(
                        (str(region.get("id") or "scoreboard"), ROI.from_dict(probe), patterns, dict(probe.get("preprocess") or region.get("preprocess") or {}))
                    )

    # -- ROI OCR helpers ---------------------------------------------------
    @staticmethod
    def _mean_confidence(blocks: Sequence[OcrBlock]) -> float:
        values: list[float] = []
        for block in blocks:
            try:
                conf = float(block.confidence)
            except (TypeError, ValueError):
                continue
            if math.isfinite(conf):
                values.append(max(0.0, min(1.0, conf)))
        if not values:
            return 0.0
        return round(sum(values) / len(values), 4)

    def _ocr_roi(
        self,
        frame: np.ndarray,
        roi: ROI,
        roi_id: str,
        preprocess_opts: Mapping[str, Any] | None,
        *,
        record: bool = True,
    ) -> list[OcrBlock]:
        crop = roi.crop(frame)
        prepared = preprocess_crop(crop, preprocess_opts)
        raw = self.ocr.read(prepared, roi_id=roi_id) or []
        blocks: list[OcrBlock] = []
        for block in raw:
            if isinstance(block, OcrBlock) and str(block.text or "").strip():
                blocks.append(block)
        blocks.sort(key=lambda b: (b.bbox.cy, b.bbox.x1))
        tags = [normalize_gamertag_text(tag) for tag in self.team_gamertags if tag]
        if not record:
            return blocks
        for block in blocks:
            fx1 = _clamp(roi.x + block.bbox.x1 * roi.w)
            fy1 = _clamp(roi.y + block.bbox.y1 * roi.h)
            fx2 = _clamp(roi.x + block.bbox.x2 * roi.w)
            fy2 = _clamp(roi.y + block.bbox.y2 * roi.h)
            x, y = fx1, fy1
            w, h = max(0.0, fx2 - fx1), max(0.0, fy2 - fy1)
            text = str(block.text or "").strip()
            normalized_text = normalize_gamertag_text(text)
            gamertag_match = any(tag in normalized_text for tag in tags if tag)
            self._last_boxes.append(
                {
                    "roi_id": roi_id,
                    "text": text,
                    "confidence": round(_clamp(float(block.confidence or 0.0)), 4),
                    "x": round(x, 5),
                    "y": round(y, 5),
                    "w": round(w, 5),
                    "h": round(h, 5),
                    "x_pct": round(x * 100.0, 3),
                    "y_pct": round(y * 100.0, 3),
                    "w_pct": round(w * 100.0, 3),
                    "h_pct": round(h * 100.0, 3),
                    "gamertag_match": gamertag_match,
                }
            )
        return blocks

    def _mapper_row_lock_for(self, frame: np.ndarray) -> RowLock | None:
        """Find the player's gamertag row across the frame (AI Game Mapper row lock)."""
        if self._mapper_row_lock_loaded:
            return self._mapper_row_lock
        self._mapper_row_lock_loaded = True
        self._mapper_row_lock = None
        if not self.gamertag:
            return None
        full = ROI(0.0, 0.0, 1.0, 1.0)
        try:
            blocks = self._ocr_roi(
                frame, full, "mapper:rowlock", {"scale": 2.0, "threshold": "adaptive"}, record=False
            )
        except Exception as exc:
            logger.debug("Mapper gamertag row-lock OCR failed: %s", exc)
            blocks = []
        if not blocks:
            return None
        self._mapper_row_lock = find_gamertag_row(
            blocks_to_frame(blocks, full),
            self.gamertag,
            min_similarity=self.profile.row_lock_min_similarity,
            row_tolerance=self.profile.row_tolerance,
        )
        return self._mapper_row_lock

    def _mapper_row_locked_roi(self, frame: np.ndarray, region: Mapping[str, Any]) -> ROI:
        """Gamertag Row-Locked mapper box: keep the x-range, follow the gamertag row Y."""
        base = ROI.from_dict(region)
        if not region.get("row_locked") or not self.gamertag:
            return base
        lock = self._mapper_row_lock_for(frame)
        if lock is None:
            return base
        y = _clamp(lock.y_center - base.h / 2.0)
        if y + base.h > 1.0:
            y = max(0.0, 1.0 - base.h)
        return ROI(base.x, y, base.w, base.h)

    def _read_banners(self, frame: np.ndarray) -> set[str]:
        texts: list[str] = []
        for roi_cfg in self.profile.banner_rois:
            roi = ROI.from_dict(roi_cfg)
            roi_id = f"banner:{roi_cfg.get('id', 'roi')}"
            try:
                blocks = self._ocr_roi(frame, roi, roi_id, roi_cfg.get("preprocess"))
            except Exception as exc:  # OCR must never kill the sampler
                logger.debug("Banner OCR failed for %s: %s", roi_id, exc)
                continue
            joined = " ".join(b.text for b in blocks)
            if joined.strip():
                texts.append(joined)
        return classify_banner_texts(texts, self._banner_patterns)

    def _read_probes(self, frame: np.ndarray) -> bool:
        for region_id, roi, patterns, opts in self._probe_specs:
            try:
                blocks = self._ocr_roi(frame, roi, f"probe:{region_id}", opts)
            except Exception as exc:
                logger.debug("Probe OCR failed for %s: %s", region_id, exc)
                continue
            joined = normalize_ocr_text(" ".join(b.text for b in blocks))
            if joined and any(pattern.search(joined) for pattern in patterns):
                return True
        return False

    def _extract_scorebug(self, frame: np.ndarray) -> dict[str, Any] | None:
        region = self.profile.scorebug
        if not isinstance(region, dict):
            return None
        fields = region.get("fields") or {}
        default_pre = region.get("preprocess") or {"scale": 3.0, "threshold": "adaptive"}
        out: dict[str, Any] = {}
        for field_name in ("left_score", "right_score", "clock"):
            cfg = fields.get(field_name)
            if not isinstance(cfg, dict):
                continue
            roi = ROI.from_dict(cfg)
            try:
                blocks = self._ocr_roi(frame, roi, f"scorebug:{field_name}", cfg.get("preprocess") or default_pre)
            except Exception as exc:
                logger.debug("Scorebug OCR failed for %s: %s", field_name, exc)
                continue
            parser = str(cfg.get("parser") or ("clock" if field_name == "clock" else "int"))
            value = None
            for block in blocks:
                value = parse_stat_value(block.text, parser)
                if value is not None:
                    break
            if value is None and blocks:
                value = parse_stat_value(" ".join(b.text for b in blocks), parser)
            if value is not None:
                out[field_name] = value
                self._last_conf[f"scorebug:{field_name}"] = self._mean_confidence(blocks)
        final_cfg = fields.get("final_banner")
        if isinstance(final_cfg, dict):
            patterns = compile_patterns({"final": list(final_cfg.get("patterns") or [])})["final"]
            roi = ROI.from_dict(final_cfg)
            final = False
            try:
                blocks = self._ocr_roi(frame, roi, "scorebug:final_banner", final_cfg.get("preprocess") or default_pre)
                texts = [normalize_ocr_text(" ".join(b.text for b in blocks))]
                final = any(p.search(t) for t in texts if t for p in patterns)
            except Exception as exc:
                logger.debug("Scorebug FINAL banner OCR failed: %s", exc)
            out["final"] = final
        return out

    def _map_scorebug(self, scorebug: Mapping[str, Any]) -> dict[str, Any]:
        left = scorebug.get("left_score")
        right = scorebug.get("right_score")
        mapped: dict[str, Any] = {}
        if left is not None or right is not None:
            if self.player_side == "right":
                if right is not None:
                    mapped["points"] = right
                if left is not None:
                    mapped["opponent_points"] = left
            else:
                if left is not None:
                    mapped["points"] = left
                if right is not None:
                    mapped["opponent_points"] = right
        if scorebug.get("clock") is not None:
            mapped["clock"] = scorebug["clock"]
        return mapped

    def _extract_table(self, frame: np.ndarray, region: Mapping[str, Any]) -> dict[str, Any]:
        roi = ROI.from_dict(region)
        roi_id = str(region.get("id") or "table")
        if region.get("field") and not region.get("columns") and region.get("row_locked"):
            roi = self._mapper_row_locked_roi(frame, region)
        try:
            blocks = self._ocr_roi(frame, roi, roi_id, region.get("preprocess"))
        except Exception as exc:
            logger.debug("Table OCR failed for %s: %s", roi_id, exc)
            return {}
        if not blocks:
            return {}
        # Part 4 AI Game Mapper simple boxes: one metric per drawn box, no
        # multi-column row table.  ``row_locked``/``anchor`` are stored as
        # metadata so the CV worker can score the game without code changes.
        if region.get("field") and not region.get("columns"):
            field_name = str(region.get("field") or "").strip()
            parser = str(region.get("parser") or "int")
            texts = [b.text for b in blocks if str(b.text or "").strip()]
            if parser == "presence":
                value: Any = bool(texts)
            else:
                value = parse_live_value(texts, region)
            if value is None or value is False:
                return {}
            if value is True:
                value = 1
            self._last_conf[roi_id] = self._mean_confidence(blocks)
            return {field_name: value}
        frame_blocks = blocks_to_frame(blocks, roi)
        if region.get("row_locked", True):
            columns = region.get("columns") or []
            if len(self.team_gamertags) > 1:
                squad = read_squad_rows(
                    frame_blocks,
                    self.team_gamertags,
                    columns,
                    min_similarity=self.profile.row_lock_min_similarity,
                    row_tolerance=self.profile.row_tolerance,
                    x_tolerance=self.profile.column_tolerance,
                )
                self._last_squad_read = {
                    "roi_id": roi_id,
                    "team_gamertags": list(self.team_gamertags),
                    "matched": squad["matched"],
                    "missing": squad["missing"],
                    "rows": squad["rows"],
                }
                values = squad["values"]
                if values:
                    self._last_conf[roi_id] = self._mean_confidence(blocks)
                return values
            lock = find_gamertag_row(
                frame_blocks,
                self.gamertag,
                min_similarity=self.profile.row_lock_min_similarity,
                row_tolerance=self.profile.row_tolerance,
            )
            if lock is None:
                return {}
            values = read_row_columns(lock, columns, x_tolerance=self.profile.column_tolerance)
            if values:
                self._last_conf[roi_id] = self._mean_confidence(blocks)
            return values
        return {}

    # -- Main entry point --------------------------------------------------
    def analyze(
        self,
        frame: np.ndarray,
        *,
        mode: str = "normal",
        burst_kind: str | None = None,
        timestamp: float | None = None,
        read_banners: bool = True,
        preset_flags: dict[str, bool] | None = None,
    ) -> FrameAnalysis:
        if frame is None or getattr(frame, "size", 0) == 0:
            raise ValueError("frame must be a non-empty image array")
        mode = "burst" if mode == "burst" else "normal"

        analysis = FrameAnalysis(mode=mode, burst_kind=burst_kind)
        self._last_conf = {}
        self._last_boxes = []
        self._mapper_row_lock = None
        self._mapper_row_lock_loaded = False
        height, width = frame.shape[:2]
        analysis.frame_size = {"width": int(width), "height": int(height)}

        detections: list[Detection] = []
        labels: set[str] = set()
        matched: set[str] = set()
        if read_banners:
            # 1) YOLOv8 HUD detections (optional, local weights only)
            if self.detector is not None:
                try:
                    detections = list(self.detector.detect(frame) or [])
                except Exception as exc:
                    logger.debug("Detector failed: %s", exc)
                    detections = []
            labels = {d.normalized_label() for d in detections if str(d.label or "").strip()}
            detection_flags: set[str] = set()
            for label in labels:
                if label in {"spectating", "victory", "defeat", "final_banner", "end_screen", "summary", "podium", "main_menu", "lobby", "warmup", "plane_infil"}:
                    detection_flags.add(label)

            # 2) Banner OCR (all sampled frames)
            matched = self._read_banners(frame)
            matched |= detection_flags
            analysis.matched_banners = sorted(matched)
        analysis.detections = sorted(labels)

        flags: dict[str, bool] = {
            "spectating": "spectating" in matched,
            "victory": "victory" in matched,
            "defeat": "defeat" in matched,
            "final_banner": "final_banner" in matched,
            "main_menu": "main_menu" in matched,
            "lobby": "lobby" in matched,
            "warmup": "warmup" in matched,
            "plane_infil": "plane_infil" in matched,
            "end_screen": "end_screen" in matched,
        }
        if preset_flags:
            # 60 FPS rewind bursts skip banner OCR and reuse the trigger frame's flags.
            for key in (
                "spectating", "victory", "defeat", "final_banner", "main_menu",
                "lobby", "warmup", "plane_infil", "end_screen",
            ):
                if preset_flags.get(key):
                    flags[key] = True

        # 3) Sports scorebug (scores + clock + FINAL banner)
        if self.profile.scorebug is not None:
            scorebug = self._extract_scorebug(frame)
            analysis.scorebug = scorebug
            if scorebug:
                if scorebug.get("final"):
                    flags["final_banner"] = True
                mapped = self._map_scorebug(scorebug)
                if mode == "burst" and burst_kind == "end":
                    analysis.summary.update(mapped)
                elif mode == "normal":
                    analysis.live.update(mapped)
                for mapped_key in ("points", "opponent_points"):
                    if mapped_key in mapped:
                        if mapped_key == "points":
                            field = "left_score" if self.player_side != "right" else "right_score"
                        else:
                            field = "right_score" if self.player_side != "right" else "left_score"
                        conf = self._last_conf.get(f"scorebug:{field}")
                        if conf is not None:
                            analysis.confidences[mapped_key] = conf

        # 4) Mid-match scoreboard trigger probe (cheap header OCR at normal samples)
        scoreboard_trigger = bool(labels & {"scoreboard"})
        if mode == "normal" and not scoreboard_trigger and self._probe_specs:
            try:
                scoreboard_trigger = self._read_probes(frame)
            except Exception as exc:
                logger.debug("Scoreboard probe failed: %s", exc)

        flags["scoreboard_trigger"] = scoreboard_trigger
        flags["end_screen"] = bool(
            flags["victory"] or flags["defeat"] or flags["final_banner"] or flags["end_screen"] or "end_screen" in matched or "summary" in labels or "podium" in labels
        )

        # 5) Live HUD counters (normal gameplay samples)
        if mode == "normal":
            for region in self.profile.live_regions:
                field_name = str(region.get("field") or "").strip()
                if not field_name:
                    continue
                anchor_label = str(region.get("anchor") or "").strip().lower()
                if anchor_label in {"fixed", "gamertag_locked", "row_locked", "gamertag_row_locked"}:
                    anchor_label = ""
                roi = ROI.from_dict(region)
                if region.get("row_locked") and region.get("mapper") and not anchor_label:
                    roi = self._mapper_row_locked_roi(frame, region)
                    if self._mapper_row_lock is not None:
                        analysis.anchors_used[field_name] = "mapper_row_lock"
                if anchor_label:
                    anchor_detection = None
                    for det in detections:
                        if det.normalized_label() != anchor_label:
                            continue
                        if anchor_detection is None or det.confidence > anchor_detection.confidence:
                            anchor_detection = det
                    if anchor_detection is not None:
                        pad = region.get("anchor_pad") or [0.05, 0.02]
                        try:
                            px, py = float(pad[0]), float(pad[1])
                        except Exception:
                            px, py = 0.05, 0.02
                        roi = expand_detection_roi(anchor_detection, px, py)
                        analysis.anchors_used[field_name] = "detector"
                    else:
                        analysis.anchors_used[field_name] = "template"
                try:
                    blocks = self._ocr_roi(frame, roi, str(region.get("id") or f"live:{field_name}"), region.get("preprocess"))
                except Exception as exc:
                    logger.debug("Live OCR failed for %s: %s", field_name, exc)
                    continue
                if field_name == "match_end":
                    # Owner-drawn Match End Trigger box: any OCR text in the box
                    # is treated as the end-of-match screen signal.
                    if blocks and any(str(b.text or "").strip() for b in blocks):
                        flags["end_screen"] = True
                        analysis.anchors_used[field_name] = "mapper_presence"
                        analysis.confidences["match_end"] = self._mean_confidence(blocks)
                    continue
                # AI Game Mapper live boxes win over packaged live regions for
                # the same field (mapper regions are sorted first).
                if field_name in analysis.live and not region.get("mapper"):
                    continue
                value = parse_live_value([b.text for b in blocks], region)
                if value is not None:
                    analysis.live[field_name] = value
                    analysis.confidences[field_name] = self._mean_confidence(blocks)

        # 6) End-of-match summary / mid-match scoreboard tables (burst frames)
        if mode == "burst":
            effective_kind = burst_kind
            if effective_kind is None:
                effective_kind = "end" if flags["end_screen"] else ("scoreboard" if scoreboard_trigger else None)
            analysis.burst_kind = effective_kind
            if effective_kind == "end":
                for region in self.profile.summary_regions:
                    roi_id = str(region.get("id") or "table")
                    values = self._extract_table(frame, region)
                    conf = self._last_conf.get(roi_id)
                    for key, value in values.items():
                        analysis.summary.setdefault(key, value)
                        if conf is not None:
                            analysis.confidences.setdefault(key, conf)
            elif effective_kind == "scoreboard":
                # Mapper scoreboard boxes answer both mid-match scoreboards and
                # end-of-match screens, so they also run on scoreboard bursts.
                scoreboard_regions = list(self.profile.scoreboard_regions)
                seen_region_ids = {str(r.get("id") or "") for r in scoreboard_regions}
                for region in self.profile.summary_regions:
                    if (
                        region.get("mapper")
                        and str(region.get("scan") or "").lower() == "scoreboard"
                        and str(region.get("id") or "") not in seen_region_ids
                    ):
                        scoreboard_regions.append(region)
                for region in scoreboard_regions:
                    roi_id = str(region.get("id") or "table")
                    values = self._extract_table(frame, region)
                    conf = self._last_conf.get(roi_id)
                    for key, value in values.items():
                        analysis.scoreboard.setdefault(key, value)
                        if conf is not None:
                            analysis.confidences.setdefault(key, conf)

        # 7) Outcome + burst trigger
        if flags["victory"] and not flags["defeat"]:
            analysis.outcome = "victory"
        elif flags["defeat"] and not flags["victory"]:
            analysis.outcome = "defeat"

        analysis.flags = flags
        if self._last_squad_read is not None:
            analysis.team_squad = dict(self._last_squad_read)
        analysis.boxes = [dict(box) for box in self._last_boxes]
        if mode == "normal":
            if flags["end_screen"]:
                analysis.trigger_burst = True
                analysis.trigger_kind = "end"
            elif scoreboard_trigger:
                analysis.trigger_burst = True
                analysis.trigger_kind = "scoreboard"
        return analysis


# ---------------------------------------------------------------------------
# 60 FPS RAM ring buffer + adaptive sampling
# ---------------------------------------------------------------------------
class FrameRingBuffer:
    """Rolling 15-second, 60 FPS RAM ring buffer for one stream.

    Frames are JPEG-encoded in memory to keep 900 × 720p frames practical
    (roughly 60–120 MB instead of 2+ GB).  Older frames are dropped when the
    capacity (``fps × retain_seconds``) or ``max_bytes`` budget is exceeded.
    """

    def __init__(
        self,
        *,
        fps: float = 60.0,
        retain_seconds: float = 15.0,
        jpeg_quality: int = 85,
        max_bytes: int = 256 * 1024 * 1024,
    ) -> None:
        self.fps = max(1.0, float(fps))
        self.retain_seconds = max(0.1, float(retain_seconds))
        self.capacity = max(1, int(math.ceil(self.fps * self.retain_seconds)))
        self.jpeg_quality = int(_clamp(float(jpeg_quality), 1.0, 100.0))
        self.max_bytes = max(1, int(max_bytes))
        self._items: deque[tuple[float, int, bytes, tuple[int, ...]]] = deque()
        self._bytes = 0
        self._seq = 0
        self._lock = threading.Lock()

    def __len__(self) -> int:
        return len(self._items)

    @property
    def approx_bytes(self) -> int:
        return self._bytes

    @property
    def newest_timestamp(self) -> float | None:
        return self._items[-1][0] if self._items else None

    @property
    def oldest_timestamp(self) -> float | None:
        return self._items[0][0] if self._items else None

    @property
    def duration(self) -> float:
        if len(self._items) < 2:
            return 0.0
        return max(0.0, self._items[-1][0] - self._items[0][0])

    def append(self, frame: np.ndarray, timestamp: float) -> int:
        if frame is None or getattr(frame, "size", 0) == 0:
            raise ValueError("frame must be a non-empty image array")
        array = np.asarray(frame)
        if array.dtype != np.uint8:
            array = np.clip(array, 0, 255).astype(np.uint8)
        ok, buffer = cv2.imencode(".jpg", array, [int(cv2.IMWRITE_JPEG_QUALITY), self.jpeg_quality])
        if not ok:
            raise ValueError("Could not JPEG-encode frame for the ring buffer")
        payload = buffer.tobytes()
        with self._lock:
            self._seq += 1
            self._items.append((float(timestamp), self._seq, payload, tuple(array.shape)))
            self._bytes += len(payload)
            while len(self._items) > self.capacity or (self._bytes > self.max_bytes and len(self._items) > 1):
                _, _, dropped, _ = self._items.popleft()
                self._bytes -= len(dropped)
            return self._seq

    def frames_between(
        self,
        start_ts: float,
        end_ts: float,
        *,
        fps: float | None = None,
        max_frames: int | None = None,
    ) -> list[tuple[float, np.ndarray]]:
        """Decode frames covering ``[start_ts, end_ts]`` sampled at ``fps``.

        Ticks at 1/``fps`` pick the nearest buffered frame, so a 2-second
        rewind at 60 FPS returns up to 121 frames even if the capture thread
        delivered frames faster or slightly slower than 60 FPS.
        """
        sample_fps = max(1.0, float(fps or self.fps))
        with self._lock:
            items = list(self._items)
        if not items:
            return []
        start = max(float(start_ts), items[0][0])
        end = min(float(end_ts), items[-1][0])
        if end < start:
            return []
        step = 1.0 / sample_fps
        tick_count = int(math.floor((end - start) / step + 1e-9)) + 1
        if max_frames is not None and tick_count > max(1, int(max_frames)):
            tick_count = max(1, int(max_frames))
        if tick_count <= 1:
            ticks = [end]
        else:
            ticks = [start + i * (end - start) / (tick_count - 1) for i in range(tick_count)]

        output: list[tuple[float, np.ndarray]] = []
        pointer = 0
        last_seq: int | None = None
        for tick in ticks:
            while pointer < len(items) - 1 and abs(items[pointer + 1][0] - tick) <= abs(items[pointer][0] - tick):
                pointer += 1
            ts, seq, payload, _shape = items[pointer]
            if seq == last_seq:
                continue
            decoded = cv2.imdecode(np.frombuffer(payload, dtype=np.uint8), cv2.IMREAD_COLOR)
            if decoded is None:
                continue
            last_seq = seq
            output.append((ts, decoded))
        return output

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
            self._bytes = 0


class AdaptiveSampler:
    """Normal gameplay sampling at 2–5 FPS with 60 FPS rewind bursts."""

    def __init__(
        self,
        normal_fps: float = 3.0,
        *,
        min_fps: float = 2.0,
        max_fps: float = 5.0,
        burst_fps: float = 60.0,
        rewind_seconds: float = 2.0,
    ) -> None:
        self.min_fps = float(min_fps)
        self.max_fps = float(max_fps)
        self.normal_fps = self.set_normal_fps(normal_fps)
        self.burst_fps = max(1.0, float(burst_fps))
        self.rewind_seconds = max(0.0, float(rewind_seconds))
        self._last_normal_ts: float | None = None

    def set_normal_fps(self, fps: float) -> float:
        self.normal_fps = _clamp(float(fps or self.min_fps), self.min_fps, self.max_fps)
        return self.normal_fps

    def should_sample(self, timestamp: float) -> bool:
        now = float(timestamp)
        if self._last_normal_ts is None or now < self._last_normal_ts:
            self._last_normal_ts = now
            return True
        if now - self._last_normal_ts + 1e-9 >= 1.0 / self.normal_fps:
            self._last_normal_ts = now
            return True
        return False

    def rewind_window(self, now: float) -> tuple[float, float]:
        return float(now) - self.rewind_seconds, float(now)


def decode_base64_image(data: str) -> np.ndarray:
    """Decode a base64 / data-URL JPEG or PNG into a BGR OpenCV frame."""
    raw = str(data or "").strip()
    if not raw:
        raise ValueError("image_base64 is empty")
    if raw.startswith("data:"):
        raw = raw.split(",", 1)[-1]
    try:
        payload = base64.b64decode(raw, validate=False)
    except (binascii.Error, ValueError) as exc:
        raise ValueError(f"image_base64 is not valid base64: {exc}") from exc
    if not payload:
        raise ValueError("image_base64 decoded to zero bytes")
    frame = cv2.imdecode(np.frombuffer(payload, dtype=np.uint8), cv2.IMREAD_COLOR)
    if frame is None or getattr(frame, "size", 0) == 0:
        raise ValueError("image_base64 is not a readable JPEG/PNG image")
    return frame
