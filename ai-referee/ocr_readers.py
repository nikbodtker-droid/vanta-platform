"""Local vision + OCR readers for the AI referee.

Reader types:
  * Static HUD counters       -> CounterReader
  * Confirmed event banners   -> BannerTracker (+ active contract helper)
  * Row-based scoreboards     -> ScoreboardReader
  * Game-end banners/placement-> MatchEndDetector

All OCR is local and open-source (EasyOCR by default, optional PaddleOCR).
Coordinates are normalized (0.0-1.0) so the same config works at 720p/1080p/4K.
"""

from __future__ import annotations

import logging
import re
import threading
from dataclasses import dataclass, field
from typing import Any, Iterable, Sequence

import cv2
import numpy as np

from hardware import device_label, resolve_use_gpu

logger = logging.getLogger("ai_referee.ocr_readers")

try:  # rapidfuzz is fast; the pure-Python fallback keeps the module standalone.
    from rapidfuzz.fuzz import ratio as _rapid_ratio

    def _sequence_ratio(a: str, b: str) -> float:
        return float(_rapid_ratio(a, b))

except Exception:  # pragma: no cover - exercised only when rapidfuzz is absent
    def _sequence_ratio(a: str, b: str) -> float:
        if not a and not b:
            return 100.0
        if not a or not b:
            return 0.0
        # Levenshtein distance -> normalized similarity percentage.
        previous = list(range(len(b) + 1))
        for i, ca in enumerate(a, start=1):
            current = [i]
            for j, cb in enumerate(b, start=1):
                insert = current[j - 1] + 1
                delete = previous[j] + 1
                replace = previous[j - 1] + (ca != cb)
                current.append(min(insert, delete, replace))
            previous = current
        distance = previous[-1]
        return (1.0 - distance / max(len(a), len(b))) * 100.0


GAMERTAG_MATCH_THRESHOLD = 0.85
GAMERTAG_STABLE_FRAMES = 2

DEFAULT_PREPROCESS: dict[str, Any] = {
    "upscale": 2.0,
    "grayscale": True,
    "threshold": None,
    "invert": False,
    "denoise": False,
    "clahe": False,
}

_OCR_CONFUSION_MAP = str.maketrans(
    {
        "0": "O",
        "1": "I",
        "5": "S",
        "8": "B",
        "2": "Z",
        "6": "G",
        "7": "T",
    }
)
_NUMERIC_CONFUSION_MAP = str.maketrans(
    {
        "O": "0",
        "o": "0",
        "Q": "0",
        "D": "0",
        "I": "1",
        "l": "1",
        "|": "1",
        "i": "1",
        "S": "5",
        "s": "5",
        "B": "8",
        "Z": "2",
        "z": "2",
        "G": "6",
        "T": "7",
    }
)


# ---------------------------------------------------------------------------
# Normalized ROI + OpenCV preprocessing
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class ROI:
    """Normalized screen region (fractions of frame width/height)."""

    x: float
    y: float
    w: float
    h: float

    def __post_init__(self) -> None:
        for name, value in (("x", self.x), ("y", self.y), ("w", self.w), ("h", self.h)):
            if not isinstance(value, (int, float)) or not np.isfinite(value):
                raise ValueError(f"ROI.{name} must be a finite number")
        if self.x < 0 or self.y < 0:
            raise ValueError("ROI x and y must be >= 0")
        if self.w <= 0 or self.h <= 0:
            raise ValueError("ROI w and h must be > 0")
        if self.x + self.w > 1.0001 or self.y + self.h > 1.0001:
            raise ValueError("ROI must stay inside the frame (x + w <= 1 and y + h <= 1)")
        if self.x > 1 or self.y > 1:
            raise ValueError("ROI x and y must be <= 1")

    @classmethod
    def from_dict(cls, data: "ROI | dict[str, Any]") -> "ROI":
        if isinstance(data, ROI):
            return data
        if not isinstance(data, dict):
            raise ValueError("ROI must be an object with x, y, w, h")
        try:
            return cls(
                x=float(data["x"]),
                y=float(data["y"]),
                w=float(data["w"]),
                h=float(data["h"]),
            )
        except KeyError as exc:
            raise ValueError(f"ROI is missing {exc.args[0]}") from exc
        except (TypeError, ValueError) as exc:
            raise ValueError(f"ROI values must be numeric: {exc}") from exc

    def as_dict(self) -> dict[str, float]:
        return {"x": self.x, "y": self.y, "w": self.w, "h": self.h}

    def to_pixels(self, width: int, height: int) -> tuple[int, int, int, int]:
        if width < 1 or height < 1:
            raise ValueError("Image dimensions must be positive")
        x1 = int(round(self.x * width))
        y1 = int(round(self.y * height))
        x2 = int(round((self.x + self.w) * width))
        y2 = int(round((self.y + self.h) * height))
        x1 = max(0, min(width - 1, x1))
        y1 = max(0, min(height - 1, y1))
        x2 = max(x1 + 1, min(width, x2))
        y2 = max(y1 + 1, min(height, y2))
        return x1, y1, x2, y2


def resolve_roi(frame: np.ndarray, roi: ROI | dict[str, Any]) -> tuple[int, int, int, int]:
    parsed = ROI.from_dict(roi)
    height, width = frame.shape[:2]
    return parsed.to_pixels(width, height)


def crop_normalized(frame: np.ndarray, roi: ROI | dict[str, Any]) -> np.ndarray:
    """Crop a normalized ROI from a frame with bounds clamping."""
    if frame is None or not isinstance(frame, np.ndarray) or frame.size == 0:
        raise ValueError("Frame is empty")
    x1, y1, x2, y2 = resolve_roi(frame, roi)
    return frame[y1:y2, x1:x2].copy()


def merge_preprocess(*overrides: dict[str, Any] | None) -> dict[str, Any]:
    merged = dict(DEFAULT_PREPROCESS)
    for override in overrides:
        if override:
            merged.update(override)
    return merged


def preprocess_image(crop: np.ndarray, preproc: dict[str, Any] | None = None) -> np.ndarray:
    """OpenCV preprocessing: denoise, upscale, grayscale, CLAHE, threshold, invert."""
    if crop is None or crop.size == 0:
        raise ValueError("Cannot preprocess an empty crop")
    options = merge_preprocess(preproc)
    image = crop.copy()

    if options.get("denoise"):
        image = cv2.medianBlur(image, 3)

    upscale = float(options.get("upscale", 1.0) or 1.0)
    if upscale <= 0 or upscale > 8:
        raise ValueError("preprocess.upscale must be between 0 and 8")
    if abs(upscale - 1.0) > 1e-6:
        image = cv2.resize(
            image,
            None,
            fx=upscale,
            fy=upscale,
            interpolation=cv2.INTER_CUBIC if upscale >= 1 else cv2.INTER_AREA,
        )

    if options.get("grayscale", True):
        if image.ndim == 3 and image.shape[2] == 4:
            image = cv2.cvtColor(image, cv2.COLOR_BGRA2GRAY)
        elif image.ndim == 3:
            image = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)

    if options.get("clahe") and image.ndim == 2:
        clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
        image = clahe.apply(image)

    threshold = options.get("threshold")
    if threshold is not None:
        if image.ndim != 2:
            image = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        if isinstance(threshold, str):
            key = threshold.strip().lower()
            if key == "otsu":
                _, image = cv2.threshold(image, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
            elif key == "adaptive":
                image = cv2.adaptiveThreshold(
                    image, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY, 31, 7
                )
            elif key in {"none", "off", ""}:
                pass
            else:
                raise ValueError(f"Unknown threshold mode: {threshold}")
        else:
            value = float(threshold)
            if not 0 <= value <= 255:
                raise ValueError("preprocess.threshold must be between 0 and 255")
            _, image = cv2.threshold(image, value, 255, cv2.THRESH_BINARY)

    if options.get("invert"):
        image = cv2.bitwise_not(image)
    return image


def crop_and_preprocess(
    frame: np.ndarray, roi: ROI | dict[str, Any], preproc: dict[str, Any] | None = None
) -> np.ndarray:
    return preprocess_image(crop_normalized(frame, roi), preproc)


def to_bgr_for_ocr(image: np.ndarray) -> np.ndarray:
    """Most OCR engines expect 3-channel BGR, even after grayscale/thresholding."""
    if image.ndim == 2:
        return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    if image.shape[2] == 4:
        return cv2.cvtColor(image, cv2.COLOR_BGRA2BGR)
    return image


# ---------------------------------------------------------------------------
# OCR engines (lazy local imports so tests can inject fakes)
# ---------------------------------------------------------------------------
@dataclass
class OCRToken:
    text: str
    confidence: float
    x1: float
    y1: float
    x2: float
    y2: float

    @property
    def cx(self) -> float:
        return (self.x1 + self.x2) / 2.0

    @property
    def cy(self) -> float:
        return (self.y1 + self.y2) / 2.0

    @property
    def width(self) -> float:
        return max(1.0, self.x2 - self.x1)

    @property
    def height(self) -> float:
        return max(1.0, self.y2 - self.y1)


def _tokens_from_results(results: Any) -> list[OCRToken]:
    """Convert EasyOCR readtext results into OCRToken records."""
    tokens: list[OCRToken] = []
    for item in results or []:
        try:
            box, text, conf = item[0], str(item[1]), float(item[2])
            xs = [float(point[0]) for point in box]
            ys = [float(point[1]) for point in box]
            tokens.append(
                OCRToken(
                    text=text.strip(),
                    confidence=max(0.0, min(1.0, conf)),
                    x1=min(xs),
                    y1=min(ys),
                    x2=max(xs),
                    y2=max(ys),
                )
            )
        except Exception:
            continue
    return tokens


class BaseOCREngine:
    """Common wrapper: serializes calls through a lock and forces local loading."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._ready = False

    def ensure_ready(self) -> None:
        raise NotImplementedError

    def _read_locked(self, image_bgr: np.ndarray) -> list[OCRToken]:
        raise NotImplementedError

    def read(self, image_bgr: np.ndarray) -> list[OCRToken]:
        self.ensure_ready()
        prepared = to_bgr_for_ocr(image_bgr)
        with self._lock:
            raw = self._read_locked(prepared)
        return [token for token in raw if token.text and token.text.strip()]

    def read_digits(self, image_bgr: np.ndarray) -> list[OCRToken]:
        """Read a tight number crop. Backends without a digits allowlist fall back to read()."""
        return self.read(image_bgr)


class EasyOCREngine(BaseOCREngine):
    """EasyOCR local backend (PyTorch). Models are downloaded once, then run offline.

    ``gpu=None`` automatically detects ``torch.cuda.is_available()``.  If CUDA is
    requested but unavailable or fails to initialize, the engine falls back to
    CPU cleanly and logs the active device.
    """

    def __init__(self, languages: Sequence[str] | None = None, gpu: bool | None = None) -> None:
        super().__init__()
        self.languages = list(languages or ["en"])
        self.gpu = resolve_use_gpu(gpu)
        self.device = device_label(self.gpu)
        self._reader: Any = None

    def ensure_ready(self) -> None:
        if self._ready:
            return
        with self._lock:
            if self._ready:
                return
            try:
                import easyocr  # type: ignore
            except Exception as exc:  # pragma: no cover - requires easyocr installed
                raise RuntimeError(
                    "EasyOCR is not installed. Run: pip install -r requirements.txt"
                ) from exc
            try:
                self._reader = easyocr.Reader(self.languages, gpu=self.gpu, verbose=False)
            except Exception as exc:  # pragma: no cover - model/GPU error
                if self.gpu:
                    logger.warning("EasyOCR CUDA initialization failed (%s); retrying on CPU Fallback.", exc)
                    self.gpu = False
                    self.device = device_label(False)
                    try:
                        self._reader = easyocr.Reader(self.languages, gpu=False, verbose=False)
                    except Exception as cpu_exc:
                        raise RuntimeError(f"Could not start EasyOCR: {cpu_exc}") from cpu_exc
                else:
                    raise RuntimeError(f"Could not start EasyOCR: {exc}") from exc
            self._ready = True
            logger.info("EasyOCR active device: %s", self.device)

    def _read_locked(self, image_bgr: np.ndarray) -> list[OCRToken]:  # pragma: no cover - OCR runtime
        results = self._reader.readtext(image_bgr, detail=1, paragraph=False)
        return _tokens_from_results(results)

    def read_digits(self, image_bgr: np.ndarray) -> list[OCRToken]:  # pragma: no cover - OCR runtime
        """Digits-only read for tight HUD number crops (fewer letter/digit mix-ups)."""
        self.ensure_ready()
        prepared = to_bgr_for_ocr(image_bgr)
        with self._lock:
            results = self._reader.readtext(prepared, detail=1, paragraph=False, allowlist="0123456789")
        return [token for token in _tokens_from_results(results) if token.text and token.text.strip()]


def _paddle_compiled_with_cuda() -> bool | None:
    """Return whether the installed PaddlePaddle build has CUDA (None when unknown)."""
    try:  # pragma: no cover - depends on optional paddle install
        import paddle  # type: ignore
    except Exception:
        return None
    candidates = [
        getattr(getattr(paddle, "device", None), "is_compiled_with_cuda", None),
        getattr(getattr(getattr(paddle, "base", None), "core", None), "is_compiled_with_cuda", None),
        getattr(getattr(getattr(paddle, "fluid", None), "core", None), "is_compiled_with_cuda", None),
    ]
    for candidate in candidates:
        if callable(candidate):
            try:
                return bool(candidate())
            except Exception:
                continue
    return None


class PaddleOCREngine(BaseOCREngine):
    """PaddleOCR local backend (set OCR_BACKEND=paddleocr).

    ``gpu=None`` automatically detects ``torch.cuda.is_available()``.  When CUDA
    is unavailable (Windows CPU) or PaddleOCR GPU initialization fails, the
    engine retries once on CPU and logs ``CPU Fallback``.
    """

    def __init__(self, languages: Sequence[str] | None = None, gpu: bool | None = None) -> None:
        super().__init__()
        self.languages = list(languages or ["en"])
        self.gpu = resolve_use_gpu(gpu)
        self.device = device_label(self.gpu)
        self._reader: Any = None

    def _build_reader(self, PaddleOCR: Any, lang: str, use_gpu: bool) -> Any:
        try:  # PaddleOCR 2.x style
            return PaddleOCR(use_angle_cls=True, lang=lang, show_log=False, use_gpu=use_gpu)
        except Exception:  # pragma: no cover - PaddleOCR 3.x style
            return PaddleOCR(
                lang=lang,
                device="gpu" if use_gpu else "cpu",
                use_textline_orientation=True,
            )

    def ensure_ready(self) -> None:
        if self._ready:
            return
        with self._lock:
            if self._ready:
                return
            try:
                from paddleocr import PaddleOCR  # type: ignore
            except Exception as exc:  # pragma: no cover - optional dependency
                raise RuntimeError(
                    "PaddleOCR is not installed. Run: pip install paddleocr paddlepaddle"
                ) from exc
            if self.gpu and _paddle_compiled_with_cuda() is False:
                logger.warning(
                    "PaddleOCR CUDA requested but PaddlePaddle is CPU-only; using CPU Fallback."
                )
                self.gpu = False
                self.device = device_label(False)
            lang = self.languages[0] if self.languages else "en"
            try:
                self._reader = self._build_reader(PaddleOCR, lang, self.gpu)
            except Exception as gpu_exc:  # pragma: no cover - model/GPU error
                if not self.gpu:
                    raise RuntimeError(f"Could not start PaddleOCR: {gpu_exc}") from gpu_exc
                logger.warning(
                    "PaddleOCR CUDA initialization failed (%s); falling back to CPU Fallback.", gpu_exc
                )
                self.gpu = False
                self.device = device_label(False)
                try:
                    self._reader = self._build_reader(PaddleOCR, lang, False)
                except Exception as cpu_exc:
                    raise RuntimeError(f"Could not start PaddleOCR: {cpu_exc}") from cpu_exc
            self._ready = True
            logger.info("PaddleOCR active device: %s", self.device)

    def _read_locked(self, image_bgr: np.ndarray) -> list[OCRToken]:  # pragma: no cover - optional backend
        raw = self._reader.ocr(image_bgr)
        tokens: list[OCRToken] = []
        if not raw:
            return tokens
        first = raw[0]
        # PaddleOCR 3.x: OCRResult/dict with parallel rec_* lists.
        if isinstance(first, dict) or hasattr(first, "get"):
            texts = list(first.get("rec_texts", []))
            scores = list(first.get("rec_scores", []))
            polys = list(first.get("rec_polys", first.get("dt_polys", [])))
            for text, conf, poly in zip(texts, scores, polys):
                xs = [float(point[0]) for point in poly]
                ys = [float(point[1]) for point in poly]
                tokens.append(
                    OCRToken(str(text).strip(), float(conf), min(xs), min(ys), max(xs), max(ys))
                )
            return tokens
        # PaddleOCR 2.x: [[ [box, (text, conf)], ... ]]
        lines = first if isinstance(first, list) else []
        for item in lines:
            try:
                box, payload = item[0], item[1]
                text, conf = payload[0], float(payload[1])
                xs = [float(point[0]) for point in box]
                ys = [float(point[1]) for point in box]
                tokens.append(OCRToken(str(text).strip(), conf, min(xs), min(ys), max(xs), max(ys)))
            except Exception:
                continue
        return tokens


def create_ocr_engine(settings: Any) -> BaseOCREngine:
    """Create the configured local OCR engine lazily."""
    backend = str(settings.ocr_backend).lower()
    if backend == "paddleocr":
        return PaddleOCREngine(settings.languages, gpu=settings.ocr_gpu)
    if backend == "easyocr":
        return EasyOCREngine(settings.languages, gpu=settings.ocr_gpu)
    raise ValueError(f"Unsupported OCR backend: {backend}")


def filter_tokens(tokens: Iterable[OCRToken], confidence_gate: float) -> list[OCRToken]:
    """Discard any OCR token below the confidence gate (default 0.90)."""
    return [token for token in tokens if token.text.strip() and token.confidence + 1e-9 >= confidence_gate]


def run_ocr(engine: Any, image_bgr: np.ndarray) -> list[OCRToken]:
    """Run an injected engine safely and normalize its return type."""
    raw = engine.read(image_bgr)
    tokens: list[OCRToken] = []
    for item in raw or []:
        if isinstance(item, OCRToken):
            tokens.append(item)
        elif isinstance(item, dict):
            tokens.append(
                OCRToken(
                    text=str(item.get("text", "")).strip(),
                    confidence=float(item.get("confidence", 0.0)),
                    x1=float(item.get("x1", 0.0)),
                    y1=float(item.get("y1", 0.0)),
                    x2=float(item.get("x2", 0.0)),
                    y2=float(item.get("y2", 0.0)),
                )
            )
        else:
            tokens.append(item)
    return [token for token in tokens if token.text and token.text.strip()]


# ---------------------------------------------------------------------------
# Text normalization, fuzzy gamertag matching, number parsing
# ---------------------------------------------------------------------------
def normalize_banner_text(text: str) -> str:
    """Uppercase, remove punctuation, collapse whitespace for exact banner checks."""
    cleaned = re.sub(r"[^A-Za-z0-9]+", " ", text or "").strip().upper()
    return re.sub(r"\s+", " ", cleaned)


def canonical_gamertag(text: str) -> str:
    """Canonical form that absorbs common OCR confusions (0/O, 1/I, 5/S, 8/B...)."""
    upper = (text or "").upper().translate(_OCR_CONFUSION_MAP)
    return re.sub(r"[^A-Z0-9]+", "", upper)


def sequence_similarity(a: str, b: str) -> float:
    """Return a 0..1 similarity ratio using rapidfuzz or a Levenshtein fallback."""
    if a == b:
        return 1.0
    if not a or not b:
        return 0.0
    return max(0.0, min(1.0, _sequence_ratio(a, b) / 100.0))


def gamertag_similarity(observed: str, expected: str) -> float:
    """Best fuzzy similarity (0..1) of the expected gamertag inside observed OCR text.

    A sliding window lets short UI labels or kill-feed lines contain the tag
    without lowering the score.  Confusable OCR characters are canonicalized
    on both sides so ``NeonPhantom#8821`` and ``NeonPhantom#BB2l`` compare equal.
    """
    expected_c = canonical_gamertag(expected)
    observed_c = canonical_gamertag(observed)
    if not expected_c or not observed_c:
        return 0.0
    if expected_c == observed_c:
        return 1.0
    if len(observed_c) <= len(expected_c) + 2:
        return sequence_similarity(observed_c, expected_c)
    best = 0.0
    exp_len = len(expected_c)
    min_len = max(1, exp_len - 4)
    max_len = min(len(observed_c), exp_len + 6)
    for length in range(min_len, max_len + 1):
        for start in range(0, len(observed_c) - length + 1):
            window = observed_c[start : start + length]
            score = sequence_similarity(window, expected_c)
            if score > best:
                best = score
                if best >= 0.995:
                    return best
    return best


def parse_number(
    raw_text: str,
    regex: str | None = None,
    group: int = 1,
    value_type: str = "int",
) -> int | float | None:
    """Parse a number with an optional regex; retry after OCR digit-confusion cleanup."""
    pattern = regex or r"-?\d+(?:\.\d+)?"
    text = (raw_text or "").strip()
    if not text:
        return None

    def extract(match: re.Match[str]) -> str | None:
        # A regex without capture groups behaves as one implicit group around
        # the whole match, so configs/snippets like r"\d+" work with group=1.
        if match.lastindex is None:
            return match.group(0) if group in (0, 1) else None
        if 1 <= group <= match.lastindex:
            return match.group(group)
        return None

    raw_match = re.search(pattern, text, flags=re.IGNORECASE)
    raw_value_text = extract(raw_match) if raw_match else None
    cleaned = text.translate(_NUMERIC_CONFUSION_MAP)
    cleaned_match = re.search(pattern, cleaned, flags=re.IGNORECASE)
    cleaned_value_text = extract(cleaned_match) if cleaned_match else None
    value_text = raw_value_text
    if raw_value_text is None:
        value_text = cleaned_value_text
    elif cleaned_value_text is not None and raw_match is not None and cleaned_match is not None:
        # Prefer a wider digit-confusion-resolved match (e.g. "l5" -> "15",
        # "I2O" -> "120") but never let a stray letter inside a label hijack
        # a clean numeric match (e.g. "KILLS 12" must stay 12, not 1).
        raw_start, raw_end = raw_match.span()
        clean_start, clean_end = cleaned_match.span()
        if (
            clean_start <= raw_start
            and clean_end >= raw_end
            and (clean_end - clean_start) > (raw_end - raw_start)
        ):
            value_text = cleaned_value_text
    if value_text is None:
        return None
    if value_text is None:
        return None
    value_text = value_text.replace(",", ".")
    try:
        if value_type == "float":
            return float(value_text)
        return int(float(value_text))
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Temporal smoothing + token geometry helpers
# ---------------------------------------------------------------------------
class TemporalSmoother:
    """Requires the same value on N consecutive frames before trusting it."""

    def __init__(self, required_frames: int = 3) -> None:
        self.required_frames = max(1, int(required_frames))
        self._candidate: Any = _MISSING
        self._streak = 0
        self.stable_value: Any = None
        self.stable_count = 0

    def reset_candidate(self) -> None:
        self._candidate = _MISSING
        self._streak = 0
        self.stable_count = 0

    @property
    def candidate(self) -> Any:
        return None if self._candidate is _MISSING else self._candidate

    @property
    def streak(self) -> int:
        return self._streak

    def update(self, value: Any) -> bool:
        """Feed one observation. Returns True once the value is stable."""
        if self._candidate is not _MISSING and value == self._candidate:
            self._streak += 1
        else:
            self._candidate = value
            self._streak = 1
        if self._streak >= self.required_frames:
            self.stable_value = value
            self.stable_count = self._streak
            return True
        return False


_MISSING = object()


def order_tokens(tokens: Sequence[OCRToken]) -> list[OCRToken]:
    """Order OCR tokens top-to-bottom and left-to-right per visual line."""
    if not tokens:
        return []
    ordered = sorted(tokens, key=lambda token: (token.y1, token.x1))
    lines: list[list[OCRToken]] = []
    for token in ordered:
        placed = False
        for line in lines:
            mean_cy = sum(item.cy for item in line) / len(line)
            mean_h = sum(item.height for item in line) / len(line)
            if abs(token.cy - mean_cy) <= max(0.55 * mean_h, 0.55 * token.height):
                line.append(token)
                placed = True
                break
        if not placed:
            lines.append([token])
    lines.sort(key=lambda line: sum(item.cy for item in line) / len(line))
    result: list[OCRToken] = []
    for line in lines:
        result.extend(sorted(line, key=lambda token: token.x1))
    return result


def tokens_text(tokens: Sequence[OCRToken]) -> str:
    """Join ordered token texts into one reading-order string."""
    return " ".join(token.text.strip() for token in order_tokens(tokens) if token.text.strip())


def group_tokens_into_lines(tokens: Sequence[OCRToken]) -> list[list[OCRToken]]:
    """Group tokens into horizontal rows, ordered top-to-bottom, left-to-right."""
    if not tokens:
        return []
    ordered = sorted(tokens, key=lambda token: (token.cy, token.x1))
    lines: list[list[OCRToken]] = []
    for token in ordered:
        matched_line: list[OCRToken] | None = None
        best_distance = float("inf")
        for line in lines:
            mean_cy = sum(item.cy for item in line) / len(line)
            mean_h = sum(item.height for item in line) / len(line)
            tolerance = max(0.6 * mean_h, 0.6 * token.height)
            distance = abs(token.cy - mean_cy)
            if distance <= tolerance and distance < best_distance:
                matched_line = line
                best_distance = distance
        if matched_line is None:
            lines.append([token])
        else:
            matched_line.append(token)
    lines.sort(key=lambda line: sum(item.cy for item in line) / len(line))
    return [sorted(line, key=lambda token: token.x1) for line in lines]


def min_confidence(tokens: Sequence[OCRToken]) -> float:
    if not tokens:
        return 0.0
    return min(token.confidence for token in tokens)


# ---------------------------------------------------------------------------
# 1) Static HUD counters
# ---------------------------------------------------------------------------
@dataclass
class CounterUpdate:
    metric: str
    value: int | float
    confidence: float
    previous: int | float | None
    changed: bool
    raw_text: str
    timestamp: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "metric": self.metric,
            "value": self.value,
            "confidence": round(self.confidence, 4),
            "previous": self.previous,
            "changed": self.changed,
            "raw_text": self.raw_text,
            "timestamp": self.timestamp,
        }


class CounterReader:
    """Fixed HUD counter reader with confidence gate, 3-frame smoothing and jump rejection."""

    def __init__(
        self,
        config: dict[str, Any],
        ocr_engine: Any,
        *,
        confidence_gate: float = 0.90,
        stable_frames: int = 3,
        default_preprocess: dict[str, Any] | None = None,
    ) -> None:
        self.metric = str(config["metric"])
        self.label = str(config.get("label", self.metric))
        self.roi = ROI.from_dict(config["roi"])
        self.regex = config.get("regex", r"-?\d+(?:\.\d+)?")
        self.group = int(config.get("group", 1))
        self.value_type = str(config.get("value_type", "int"))
        if self.value_type not in {"int", "float"}:
            raise ValueError(f"Counter {self.metric}: value_type must be int or float")
        self.min_value = config.get("min_value", 0)
        self.max_value = config.get("max_value")
        self.max_step = config.get("max_step", 25)
        self.allow_decrease = bool(config.get("allow_decrease", False))
        self.preprocess = merge_preprocess(default_preprocess, config.get("preprocess"))
        self.ocr_engine = ocr_engine
        self.confidence_gate = float(confidence_gate)
        self.smoother = TemporalSmoother(stable_frames)

        self.current: int | float | None = None
        self.current_confidence: float = 0.0
        self.current_raw_text: str = ""
        self.accepted_at: float | None = None
        self.last_attempt: dict[str, Any] = {
            "parsed": False,
            "confidence": 0.0,
            "text": "",
            "timestamp": None,
            "reason": "not_read",
        }
        self.rejections: list[dict[str, Any]] = []

    def snapshot(self) -> dict[str, Any]:
        return {
            "metric": self.metric,
            "value": self.current,
            "confidence": round(self.current_confidence, 4),
            "raw_text": self.current_raw_text,
            "accepted_at": self.accepted_at,
        }

    def _reject(self, reason: str, timestamp: float, raw: dict[str, Any] | None = None) -> None:
        entry = {"metric": self.metric, "reason": reason, "timestamp": timestamp}
        if raw:
            entry.update(raw)
        self.rejections.append(entry)
        if len(self.rejections) > 50:
            self.rejections = self.rejections[-50:]

    def read(self, frame: np.ndarray, timestamp: float) -> CounterUpdate | None:
        try:
            processed = crop_and_preprocess(frame, self.roi, self.preprocess)
            tokens = filter_tokens(run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate)
        except Exception:
            tokens = []
        if not tokens:
            self.smoother.reset_candidate()
            self.last_attempt = {
                "parsed": False,
                "confidence": 0.0,
                "text": "",
                "timestamp": timestamp,
                "reason": "unreadable_or_below_confidence_gate",
            }
            return None

        text = tokens_text(tokens)
        confidence = min_confidence(tokens)
        value = parse_number(text, self.regex, self.group, self.value_type)
        if value is None:
            self.smoother.reset_candidate()
            self.last_attempt = {
                "parsed": False,
                "confidence": round(confidence, 4),
                "text": text,
                "timestamp": timestamp,
                "reason": "parse_failed",
            }
            return None

        if confidence + 1e-9 < self.confidence_gate:
            self.smoother.reset_candidate()
            self.last_attempt = {
                "parsed": False,
                "confidence": round(confidence, 4),
                "text": text,
                "timestamp": timestamp,
                "reason": "below_confidence_gate",
            }
            return None

        if self.min_value is not None and value < self.min_value:
            self.smoother.reset_candidate()
            self.last_attempt = {
                "parsed": False,
                "confidence": round(confidence, 4),
                "text": text,
                "timestamp": timestamp,
                "reason": "below_min_value",
            }
            self._reject("below_min_value", timestamp, {"value": value})
            return None
        if self.max_value is not None and value > self.max_value:
            self.smoother.reset_candidate()
            self.last_attempt = {
                "parsed": False,
                "confidence": round(confidence, 4),
                "text": text,
                "timestamp": timestamp,
                "reason": "above_max_value",
            }
            self._reject("above_max_value", timestamp, {"value": value})
            return None

        self.last_attempt = {
            "parsed": True,
            "confidence": round(confidence, 4),
            "text": text,
            "timestamp": timestamp,
            "reason": "ok",
        }

        if not self.smoother.update(value):
            return None

        # Stable reading; now enforce state lock + no backwards/jump anomalies.
        previous = self.current
        if previous is None:
            self.current = value
            self.current_confidence = confidence
            self.current_raw_text = text
            self.accepted_at = timestamp
            return CounterUpdate(self.metric, value, confidence, None, True, text, timestamp)

        if value == previous:
            self.current_confidence = confidence
            self.current_raw_text = text
            return CounterUpdate(self.metric, value, confidence, previous, False, text, timestamp)

        if value < previous and not self.allow_decrease:
            self._reject(
                "backwards_decrease",
                timestamp,
                {"previous": previous, "value": value, "text": text},
            )
            return None

        delta = abs(value - previous) if self.allow_decrease else value - previous
        if self.max_step is not None and delta > float(self.max_step):
            self._reject(
                "impossible_jump",
                timestamp,
                {"previous": previous, "value": value, "max_step": self.max_step, "text": text},
            )
            return None

        self.current = value
        self.current_confidence = confidence
        self.current_raw_text = text
        self.accepted_at = timestamp
        return CounterUpdate(self.metric, value, confidence, previous, True, text, timestamp)


# ---------------------------------------------------------------------------
# 2) Confirmed event banners
# ---------------------------------------------------------------------------
@dataclass
class BannerRead:
    banner: str
    raw_text: str = ""
    normalized_text: str = ""
    confidence: float = 0.0
    matched_complete: bool = False
    ignored: bool = False
    event: bool = False
    reason: str = "unreadable"
    timestamp: float | None = None
    metric: str | None = None
    cooldown_seconds: float = 15.0


class BannerTracker:
    """Exact completion-banner state machine with 3-frame confirm and 15s debounce."""

    def __init__(
        self,
        name: str,
        config: dict[str, Any],
        ocr_engine: Any,
        *,
        confidence_gate: float = 0.90,
        stable_frames: int = 3,
        default_preprocess: dict[str, Any] | None = None,
        default_cooldown_seconds: float = 15.0,
    ) -> None:
        self.name = name
        self.config = config
        self.label = str(config.get("label", name))
        self.roi = ROI.from_dict(config["roi"])
        self.complete_text = str(config["complete_text"])
        self.complete_norm = normalize_banner_text(self.complete_text)
        self.ignore_norms = [
            normalize_banner_text(item) for item in config.get("ignore_texts", []) if normalize_banner_text(item)
        ]
        self.metric = config.get("metric")
        self.cooldown_seconds = float(config.get("cooldown_seconds", default_cooldown_seconds))
        self.preprocess = merge_preprocess(default_preprocess, config.get("preprocess"))
        self.ocr_engine = ocr_engine
        self.confidence_gate = float(confidence_gate)
        self.smoother = TemporalSmoother(stable_frames)

        self.presence_active = False
        self.unreadable_streak = 0
        self.last_counted_at: float | None = None
        self.counted_events: list[dict[str, Any]] = []
        self.last_read = BannerRead(
            banner=name,
            metric=self.metric,
            cooldown_seconds=self.cooldown_seconds,
        )

    def snapshot(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "metric": self.metric,
            "count": len(self.counted_events),
            "last_counted_at": self.last_counted_at,
            "presence_active": self.presence_active,
            "cooldown_seconds": self.cooldown_seconds,
            "events": self.counted_events[-10:],
        }

    def read(self, frame: np.ndarray, timestamp: float) -> BannerRead:
        try:
            processed = crop_and_preprocess(frame, self.roi, self.preprocess)
            tokens = filter_tokens(run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate)
        except Exception:
            tokens = []
        if not tokens:
            self.smoother.reset_candidate()
            # Sustained unreadable/blank crops mean the banner is gone (it may have
            # faded out without any confident text in between).  A few consecutive
            # blank frames are required so one dropped OCR frame cannot re-arm it.
            self.unreadable_streak += 1
            if self.unreadable_streak >= self.smoother.required_frames:
                self.presence_active = False
            self.last_read = BannerRead(
                banner=self.name,
                metric=self.metric,
                cooldown_seconds=self.cooldown_seconds,
                timestamp=timestamp,
                reason="unreadable_or_below_confidence_gate",
            )
            return self.last_read

        self.unreadable_streak = 0
        raw_text = tokens_text(tokens)
        confidence = min_confidence(tokens)
        norm = normalize_banner_text(raw_text)
        ignored = any(phrase in norm for phrase in self.ignore_norms) or (
            "FAILED" in norm and self.complete_norm not in norm
        )

        if norm == self.complete_norm and not ignored:
            stable = self.smoother.update(norm)
            if not stable:
                read = BannerRead(
                    banner=self.name,
                    raw_text=raw_text,
                    normalized_text=norm,
                    confidence=confidence,
                    matched_complete=True,
                    ignored=False,
                    event=False,
                    reason="confirming",
                    timestamp=timestamp,
                    metric=self.metric,
                    cooldown_seconds=self.cooldown_seconds,
                )
            elif self.presence_active:
                read = BannerRead(
                    banner=self.name,
                    raw_text=raw_text,
                    normalized_text=norm,
                    confidence=confidence,
                    matched_complete=True,
                    ignored=False,
                    event=False,
                    reason="presence_already_counted",
                    timestamp=timestamp,
                    metric=self.metric,
                    cooldown_seconds=self.cooldown_seconds,
                )
            else:
                self.presence_active = True
                if self.last_counted_at is not None and (timestamp - self.last_counted_at) < self.cooldown_seconds:
                    read = BannerRead(
                        banner=self.name,
                        raw_text=raw_text,
                        normalized_text=norm,
                        confidence=confidence,
                        matched_complete=True,
                        ignored=False,
                        event=False,
                        reason="cooldown",
                        timestamp=timestamp,
                        metric=self.metric,
                        cooldown_seconds=self.cooldown_seconds,
                    )
                else:
                    read = BannerRead(
                        banner=self.name,
                        raw_text=raw_text,
                        normalized_text=norm,
                        confidence=confidence,
                        matched_complete=True,
                        ignored=False,
                        event=True,
                        reason="confirmed_complete",
                        timestamp=timestamp,
                        metric=self.metric,
                        cooldown_seconds=self.cooldown_seconds,
                    )
        else:
            # Any confident non-matching text (including CONTRACT FAILED or an
            # active/uncompleted contract overlay) ends the current banner presence.
            self.smoother.reset_candidate()
            self.presence_active = False
            read = BannerRead(
                banner=self.name,
                raw_text=raw_text,
                normalized_text=norm,
                confidence=confidence,
                matched_complete=False,
                ignored=ignored,
                event=False,
                reason="ignored_text" if ignored else "not_complete",
                timestamp=timestamp,
                metric=self.metric,
                cooldown_seconds=self.cooldown_seconds,
            )
        self.last_read = read
        return read

    def mark_counted(
        self,
        timestamp: float,
        *,
        raw_text: str = "",
        confidence: float = 0.0,
        contract_type: str | None = None,
        active_contract_text: str | None = None,
    ) -> None:
        """Call after the match accepts an event (e.g. contract type verified)."""
        self.last_counted_at = timestamp
        entry: dict[str, Any] = {
            "timestamp": timestamp,
            "raw_text": raw_text or self.complete_text,
            "confidence": round(confidence, 4),
        }
        if contract_type:
            entry["contract_type"] = contract_type
            entry["active_contract_text"] = active_contract_text
        self.counted_events.append(entry)
        if len(self.counted_events) > 50:
            self.counted_events = self.counted_events[-50:]
        self.smoother.reset_candidate()


def read_active_contract_box(
    frame: np.ndarray,
    box_roi: ROI | dict[str, Any],
    ocr_engine: Any,
    *,
    confidence_gate: float = 0.90,
    preprocess: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Read the active contract box (used right before CONTRACT COMPLETE)."""
    try:
        processed = crop_and_preprocess(frame, box_roi, preprocess)
        tokens = filter_tokens(run_ocr(ocr_engine, to_bgr_for_ocr(processed)), confidence_gate)
    except Exception:
        return None
    if not tokens:
        return None
    text = tokens_text(tokens)
    return {
        "text": text,
        "normalized": normalize_banner_text(text),
        "confidence": min_confidence(tokens),
    }


def contract_type_matches(active_text: str, expected_type: str, config: dict[str, Any]) -> bool:
    """Check the active contract box text against the configured aliases for a contract type."""
    normalized = normalize_banner_text(active_text)
    key = expected_type.strip().lower().replace(" ", "_").replace("-", "_")
    aliases = None
    for name, values in (config.get("contract_types") or {}).items():
        if str(name).strip().lower().replace(" ", "_").replace("-", "_") == key:
            aliases = values
            break
    candidates = aliases if aliases is not None else [expected_type]
    for alias in candidates:
        alias_norm = normalize_banner_text(str(alias))
        if alias_norm and alias_norm in normalized:
            return True
    return False


# ---------------------------------------------------------------------------
# 3) Row-based scoreboard / box score reader
# ---------------------------------------------------------------------------
@dataclass
class ScoreboardReading:
    metrics: dict[str, int | float]
    confidence: float
    similarity: float
    name_text: str
    raw_text: str
    timestamp: float
    stable: bool = True
    is_final: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "metrics": self.metrics,
            "confidence": round(self.confidence, 4),
            "similarity": round(self.similarity, 4),
            "name_text": self.name_text,
            "raw_text": self.raw_text,
            "timestamp": self.timestamp,
            "stable": self.stable,
            "is_final": self.is_final,
        }


class ScoreboardReader:
    """Locate the linked gamertag row first, then read stat columns to its right."""

    def __init__(
        self,
        config: dict[str, Any],
        ocr_engine: Any,
        *,
        confidence_gate: float = 0.90,
        stable_frames: int = 3,
        default_preprocess: dict[str, Any] | None = None,
    ) -> None:
        self.config = config or {}
        self.enabled = bool(self.config.get("enabled", False))
        self.label = str(self.config.get("label", "Final scoreboard"))
        self.ocr_engine = ocr_engine
        self.confidence_gate = float(confidence_gate)
        self.smoother = TemporalSmoother(stable_frames)
        self.final_signal = bool(self.config.get("final_signal", False))
        self.final_locked = False
        self.last_reading: ScoreboardReading | None = None
        self.last_debug: dict[str, Any] = {}

        self.roi: ROI | None = None
        self.columns: list[dict[str, Any]] = []
        self.name_x1 = 0.0
        self.name_x2 = 0.34
        self.row_tolerance = 0.025
        self.column_tolerance = 0.035
        self.preprocess: dict[str, Any] = merge_preprocess(default_preprocess)

        if self.enabled:
            self.roi = ROI.from_dict(self.config["roi"])
            self.preprocess = merge_preprocess(default_preprocess, self.config.get("preprocess"))
            name_zone = self.config.get("name_zone") or {}
            self.name_x1 = float(name_zone.get("x1", 0.0))
            self.name_x2 = float(name_zone.get("x2", 0.34))
            self.row_tolerance = float(self.config.get("row_tolerance", 0.025))
            self.column_tolerance = float(self.config.get("column_tolerance", 0.035))
            self.columns = list(self.config.get("columns") or [])
            if not self.columns:
                raise ValueError("Scoreboard is enabled but has no stat columns")

    def snapshot(self) -> dict[str, Any]:
        return {
            "enabled": self.enabled,
            "label": self.label,
            "final_signal": self.final_signal,
            "final_locked": self.final_locked,
            "last_reading": self.last_reading.to_dict() if self.last_reading else None,
        }

    def _find_name_row(
        self, lines: list[list[OCRToken]], expected_gamertag: str, width: float, height: float
    ) -> tuple[list[OCRToken], float, float] | None:
        """Return (name_tokens, similarity, row_center_y_normalized) for the best row."""
        best: tuple[list[OCRToken], float, float] | None = None
        for line in lines:
            name_tokens = [
                token
                for token in line
                if self.name_x1 - 0.01 <= (token.cx / width) <= self.name_x2 + 0.01
            ]
            if not name_tokens:
                continue
            name_text = " ".join(token.text.strip() for token in sorted(name_tokens, key=lambda t: t.x1))
            similarity = gamertag_similarity(name_text, expected_gamertag)
            if similarity >= GAMERTAG_MATCH_THRESHOLD and (best is None or similarity > best[1]):
                row_cy = sum(token.cy for token in name_tokens) / len(name_tokens) / height
                best = (name_tokens, similarity, row_cy)
        return best

    def read(self, frame: np.ndarray, expected_gamertag: str, timestamp: float) -> ScoreboardReading | None:
        if not self.enabled or self.final_locked or self.roi is None:
            return None
        try:
            processed = crop_and_preprocess(frame, self.roi, self.preprocess)
            height, width = processed.shape[:2]
            tokens = filter_tokens(run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate)
        except Exception:
            tokens = []
        if not tokens:
            self.smoother.reset_candidate()
            self.last_debug = {"reason": "unreadable", "timestamp": timestamp}
            return None

        lines = group_tokens_into_lines(tokens)
        found = self._find_name_row(lines, expected_gamertag, width, height)
        if not found:
            self.smoother.reset_candidate()
            self.last_debug = {
                "reason": "gamertag_row_not_found",
                "expected_gamertag": expected_gamertag,
                "line_count": len(lines),
                "timestamp": timestamp,
            }
            return None

        name_tokens, similarity, row_cy = found
        name_text = " ".join(token.text.strip() for token in sorted(name_tokens, key=lambda t: t.x1))
        name_right = max(token.x2 for token in name_tokens) / width
        row_height = (sum(token.height for token in name_tokens) / len(name_tokens)) / height
        y_tolerance = max(self.row_tolerance, row_height * 0.85)

        metrics: dict[str, int | float] = {}
        used_tokens: list[OCRToken] = list(name_tokens)
        missing_columns: list[str] = []
        name_token_ids = {id(token) for token in name_tokens}

        for column in self.columns:
            metric = str(column["metric"])
            col_x = float(column["x"])
            x_tol = float(column.get("x_tolerance", self.column_tolerance))
            required = bool(column.get("required", True))
            value_type = str(column.get("value_type", "int"))
            # Stat columns must be aligned to the right of the player's name.
            if col_x <= name_right + 0.002:
                if required:
                    missing_columns.append(metric)
                continue
            candidates: list[tuple[float, OCRToken]] = []
            for token in tokens:
                if id(token) in name_token_ids:
                    continue
                cx_norm = token.cx / width
                cy_norm = token.cy / height
                dx = abs(cx_norm - col_x)
                if dx <= x_tol and abs(cy_norm - row_cy) <= y_tolerance:
                    candidates.append((dx, token))
            if not candidates:
                if required:
                    missing_columns.append(metric)
                continue
            candidates.sort(key=lambda item: item[0])
            value_token = candidates[0][1]
            value = parse_number(
                value_token.text,
                column.get("regex", r"-?\d+(?:\.\d+)?"),
                int(column.get("group", 1)),
                value_type,
            )
            if value is None:
                if required:
                    missing_columns.append(metric)
                continue
            metrics[metric] = value
            used_tokens.append(value_token)

        if missing_columns or not metrics:
            self.smoother.reset_candidate()
            self.last_debug = {
                "reason": "missing_columns",
                "missing_columns": missing_columns,
                "name_text": name_text,
                "similarity": round(similarity, 4),
                "timestamp": timestamp,
            }
            return None

        confidence = min_confidence(used_tokens)
        if confidence + 1e-9 < self.confidence_gate:
            self.smoother.reset_candidate()
            self.last_debug = {"reason": "below_confidence_gate", "confidence": confidence, "timestamp": timestamp}
            return None

        key = tuple(sorted(metrics.items()))
        stable = self.smoother.update(key)
        raw_text = tokens_text(tokens)
        self.last_debug = {
            "reason": "stable" if stable else "confirming",
            "name_text": name_text,
            "similarity": round(similarity, 4),
            "metrics": metrics,
            "timestamp": timestamp,
        }
        if not stable:
            return None

        is_final = False
        if self.final_signal and not self.final_locked:
            self.final_locked = True
            is_final = True

        reading = ScoreboardReading(
            metrics=metrics,
            confidence=confidence,
            similarity=similarity,
            name_text=name_text,
            raw_text=raw_text,
            timestamp=timestamp,
            stable=True,
            is_final=is_final,
        )
        self.last_reading = reading
        return reading


# ---------------------------------------------------------------------------
# 4) Team score bug (sports games: "LAL 102 - 98 BOS")
# ---------------------------------------------------------------------------
DEFAULT_SCORE_BUG_PATTERN = (
    r"(?P<left>[A-Za-z]{2,12})\s*(?P<left_score>\d{1,3})\s*[^A-Za-z0-9]+\s*"
    r"(?P<right_score>\d{1,3})\s*(?P<right>[A-Za-z]{2,12})"
)


@dataclass
class ScoreBugReading:
    """One stable two-team score reading (names may be empty when the bug has no team text)."""

    left_name: str
    left_score: int
    right_name: str
    right_score: int
    confidence: float
    raw_text: str
    timestamp: float

    @property
    def signature(self) -> tuple[str, int, int, str]:
        return (self.left_name.upper(), self.left_score, self.right_score, self.right_name.upper())

    def to_dict(self) -> dict[str, Any]:
        return {
            "left_name": self.left_name,
            "left_score": self.left_score,
            "right_name": self.right_name,
            "right_score": self.right_score,
            "confidence": round(self.confidence, 4),
            "raw_text": self.raw_text,
            "timestamp": self.timestamp,
        }


class ScoreBugReader:
    """Reads a two-team score bug (e.g. "LAL 102 - 98 BOS") and keeps the last stable score.

    The pattern must have named groups ``left``, ``left_score``, ``right_score`` and
    ``right``. The score groups accept common OCR digit confusions (O -> 0, I -> 1 ...).
    """

    def __init__(
        self,
        config: dict[str, Any],
        ocr_engine: Any,
        *,
        confidence_gate: float = 0.90,
        stable_frames: int = 3,
        default_preprocess: dict[str, Any] | None = None,
    ) -> None:
        self.config = config or {}
        self.enabled = bool(self.config.get("enabled", False))
        self.label = str(self.config.get("label", "Score bug"))
        self.ocr_engine = ocr_engine
        self.confidence_gate = float(confidence_gate)
        self.smoother = TemporalSmoother(stable_frames)
        self.pattern = re.compile(str(self.config.get("pattern") or DEFAULT_SCORE_BUG_PATTERN))
        self.min_score = int(self.config.get("min_score", 0))
        self.max_score = int(self.config.get("max_score", 300))
        self.roi: ROI | None = ROI.from_dict(self.config["roi"]) if self.enabled else None
        self.preprocess = merge_preprocess(default_preprocess, self.config.get("preprocess"))
        self.last_reading: ScoreBugReading | None = None
        self.last_debug: dict[str, Any] = {}

    @staticmethod
    def _repair_digits(tokens: Sequence[OCRToken]) -> str:
        """Join tokens in reading order and repair digit confusions in number-like tokens ("1O2" -> "102")."""
        parts: list[str] = []
        for token in order_tokens(tokens):
            text = token.text.strip()
            if not text:
                continue
            if any(ch.isdigit() for ch in text) and re.fullmatch(r"[0-9OoQDIli|SsBZzGT.]+", text):
                text = text.translate(_NUMERIC_CONFUSION_MAP)
            parts.append(text)
        return " ".join(parts)

    def _parse(self, text: str) -> tuple[str, int, int, str] | None:
        match = self.pattern.search(text or "")
        if not match:
            return None
        groups = match.groupdict()
        left_name = str(groups.get("left") or "").strip()
        right_name = str(groups.get("right") or "").strip()
        left_raw = str(groups.get("left_score") or "").strip()
        right_raw = str(groups.get("right_score") or "").strip()
        if not (left_name and right_name and left_raw and right_raw):
            return None
        left = parse_number(left_raw, r"\d+", 1, "int")
        right = parse_number(right_raw, r"\d+", 1, "int")
        if left is None or right is None:
            return None
        left_value, right_value = int(left), int(right)
        if not (self.min_score <= left_value <= self.max_score and self.min_score <= right_value <= self.max_score):
            return None
        return left_name.upper() if len(left_name) <= 4 else left_name, left_value, right_value, (
            right_name.upper() if len(right_name) <= 4 else right_name
        )

    def read(self, frame: np.ndarray, timestamp: float) -> ScoreBugReading | None:
        if not self.enabled or self.roi is None:
            return None
        try:
            processed = crop_and_preprocess(frame, self.roi, self.preprocess)
            tokens = filter_tokens(run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate)
        except Exception:
            tokens = []
        if not tokens:
            self.smoother.reset_candidate()
            self.last_debug = {"reason": "unreadable", "timestamp": timestamp}
            return None

        raw_text = tokens_text(tokens)
        confidence = min_confidence(tokens)
        parsed = self._parse(raw_text)
        if parsed is None:
            parsed = self._parse(self._repair_digits(tokens))
        if parsed is None:
            self.smoother.reset_candidate()
            self.last_debug = {"reason": "parse_failed", "text": raw_text, "timestamp": timestamp}
            return None
        if not self.smoother.update(parsed):
            self.last_debug = {"reason": "confirming", "text": raw_text, "timestamp": timestamp}
            return None

        left_name, left_score, right_score, right_name = parsed
        reading = ScoreBugReading(
            left_name=left_name,
            left_score=left_score,
            right_name=right_name,
            right_score=right_score,
            confidence=confidence,
            raw_text=raw_text,
            timestamp=timestamp,
        )
        self.last_reading = reading
        self.last_debug = {"reason": "stable", "text": raw_text, "timestamp": timestamp}
        return reading


# ---------------------------------------------------------------------------
# Game-end detection (VICTORY/DEFEAT banners + final placement)
# ---------------------------------------------------------------------------
class MatchEndDetector:
    """Watches for VICTORY/DEFEAT banners or a final placement card; latches once."""

    def __init__(
        self,
        config: dict[str, Any] | None,
        ocr_engine: Any,
        *,
        confidence_gate: float = 0.90,
        stable_frames: int = 3,
        default_preprocess: dict[str, Any] | None = None,
    ) -> None:
        self.config = config or {}
        self.ocr_engine = ocr_engine
        self.confidence_gate = float(confidence_gate)
        self.stable_frames = int(stable_frames)
        self.default_preprocess = default_preprocess
        self.locked_signal: dict[str, Any] | None = None
        self.banners: list[dict[str, Any]] = []
        self.placement_cfg: dict[str, Any] | None = None
        self.placement_smoother = TemporalSmoother(self.stable_frames)
        self.banner_smoothers: dict[str, TemporalSmoother] = {}

        for index, banner in enumerate(self.config.get("banners") or []):
            name = str(banner.get("name", f"banner_{index}"))
            parsed = {
                "name": name,
                "roi": ROI.from_dict(banner["roi"]),
                "victory": [normalize_banner_text(x) for x in banner.get("victory_texts", [])],
                "defeat": [normalize_banner_text(x) for x in banner.get("defeat_texts", [])],
                "preprocess": merge_preprocess(default_preprocess, banner.get("preprocess")),
            }
            self.banners.append(parsed)
            self.banner_smoothers[name] = TemporalSmoother(self.stable_frames)

        placement = self.config.get("final_placement")
        if placement and placement.get("roi") and placement.get("regex"):
            self.placement_cfg = {
                "roi": ROI.from_dict(placement["roi"]),
                "regex": placement.get("regex", r"(\d+)"),
                "group": int(placement.get("group", 1)),
                "preprocess": merge_preprocess(default_preprocess, placement.get("preprocess")),
            }

    def snapshot(self) -> dict[str, Any]:
        return {
            "locked_signal": self.locked_signal,
        }

    def _lock(self, signal: dict[str, Any]) -> dict[str, Any] | None:
        if self.locked_signal is not None:
            return None
        self.locked_signal = signal
        return signal

    def lock_scoreboard(self, reading: ScoreboardReading) -> dict[str, Any] | None:
        """Use a stable final scoreboard as the match-end signal."""
        return self._lock(
            {
                "result": "unknown",
                "reason": "final_scoreboard",
                "confidence": reading.confidence,
                "timestamp": reading.timestamp,
                "raw_text": reading.name_text,
                "region": "final_scoreboard",
            }
        )

    def update(self, frame: np.ndarray, timestamp: float) -> dict[str, Any] | None:
        # Even after a scoreboard/placement end signal, keep scanning banners so
        # a VICTORY/DEFEAT banner can upgrade an unknown result (needed by
        # team_round_match confirmation during the final grace window).
        for banner in self.banners:
            try:
                processed = crop_and_preprocess(frame, banner["roi"], banner["preprocess"])
                tokens = filter_tokens(
                    run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate
                )
            except Exception:
                tokens = []
            smoother = self.banner_smoothers[banner["name"]]
            if not tokens:
                smoother.reset_candidate()
                continue
            raw_text = tokens_text(tokens)
            norm = normalize_banner_text(raw_text)
            confidence = min_confidence(tokens)
            kind: str | None = None
            if norm in banner["victory"]:
                kind = "victory"
            elif norm in banner["defeat"]:
                kind = "defeat"
            if kind is None:
                smoother.reset_candidate()
                continue
            if smoother.update((kind, norm)):
                signal = {
                    "result": kind,
                    "reason": "banner",
                    "confidence": confidence,
                    "timestamp": timestamp,
                    "raw_text": raw_text,
                    "region": banner["name"],
                }
                if self.locked_signal is None:
                    self.locked_signal = signal
                    return signal
                if self.locked_signal.get("reason") != "banner":
                    # Upgrade a scoreboard/placement-only signal with banner evidence.
                    self.locked_signal = signal
                    return signal
                return None

        if self.locked_signal is not None:
            return None

        if self.placement_cfg is not None:
            try:
                processed = crop_and_preprocess(
                    frame, self.placement_cfg["roi"], self.placement_cfg["preprocess"]
                )
                tokens = filter_tokens(
                    run_ocr(self.ocr_engine, to_bgr_for_ocr(processed)), self.confidence_gate
                )
            except Exception:
                tokens = []
            if tokens:
                raw_text = tokens_text(tokens)
                value = parse_number(
                    raw_text,
                    self.placement_cfg["regex"],
                    self.placement_cfg["group"],
                    "int",
                )
                if value is not None and value > 0:
                    if self.placement_smoother.update(int(value)):
                        return self._lock(
                            {
                                "result": "unknown",
                                "reason": "final_placement",
                                "final_placement": int(value),
                                "confidence": min_confidence(tokens),
                                "timestamp": timestamp,
                                "raw_text": raw_text,
                                "region": "final_placement",
                            }
                        )
                else:
                    self.placement_smoother.reset_candidate()
            else:
                self.placement_smoother.reset_candidate()

        return None


# ---------------------------------------------------------------------------
# Gamertag-region OCR helper
# ---------------------------------------------------------------------------
def read_text_region(
    frame: np.ndarray,
    region: dict[str, Any],
    ocr_engine: Any,
    *,
    confidence_gate: float = 0.90,
    default_preprocess: dict[str, Any] | None = None,
) -> tuple[str, float] | None:
    """OCR a text region and return (reading-order text, minimum token confidence)."""
    try:
        processed = crop_and_preprocess(
            frame, ROI.from_dict(region["roi"]), merge_preprocess(default_preprocess, region.get("preprocess"))
        )
        tokens = filter_tokens(run_ocr(ocr_engine, to_bgr_for_ocr(processed)), confidence_gate)
    except Exception:
        return None
    if not tokens:
        return None
    return tokens_text(tokens), min_confidence(tokens)
