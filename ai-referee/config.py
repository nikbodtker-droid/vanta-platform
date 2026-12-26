"""Environment-driven settings for the self-hosted AI referee microservice."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parent


def load_dotenv(path: Path | None = None) -> None:
    """Load simple KEY=VALUE pairs from .env without overriding real env vars."""
    env_path = path or SERVICE_DIR / ".env"
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        if key and key not in os.environ:
            os.environ[key] = value


def _env_str(name: str, default: str | None) -> str | None:
    value = os.environ.get(name)
    if value is None:
        return default
    value = value.strip()
    return value if value else default


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _env_optional_bool(name: str, default: bool | None = None) -> bool | None:
    """Read a tri-state bool: unset/auto -> default (automatic hardware detection)."""
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    value = raw.strip().lower()
    if value in {"auto", "detect", "cuda", "gpu"}:
        return None
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off", "cpu"}:
        return False
    return default


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return int(raw.strip())


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return float(raw.strip())


@dataclass
class Settings:
    """Runtime configuration. Every field can be overridden with an env var."""

    # Server
    host: str = "0.0.0.0"
    port: int = 8000

    # Shared-secret authentication for every worker endpoint (X-VANTA-WORKER-SECRET).
    worker_secret: str = ""

    # Capacity + storage
    max_concurrent_matches: int = 10
    proofs_dir: str = "./proofs"
    retention_days: float = 7.0
    cleanup_interval_hours: float = 6.0

    # OCR
    ocr_backend: str = "easyocr"  # easyocr | paddleocr
    ocr_languages: str = "en"
    # None = auto-detect torch.cuda.is_available(); True requests CUDA (CPU fallback if absent).
    ocr_gpu: bool | None = None
    ocr_confidence_gate: float = 0.90
    ocr_stable_frames: int = 3

    # Adaptive frame sampling
    sample_interval_seconds: float = 3.0
    fast_sample_interval_seconds: float = 1.0
    fast_progress_threshold: float = 0.80

    # Stream integrity + pre-match HUD check
    pre_match_window_seconds: float = 30.0
    frozen_frame_seconds: float = 30.0
    scene_cut_threshold: float = 45.0
    scene_cut_min_gap_seconds: float = 2.0
    frame_timeout_seconds: float = 15.0
    stream_connect_timeout_seconds: float = 20.0
    offline_retry_seconds: float = 5.0
    max_wager_duration_seconds: float = 4 * 60 * 60.0
    final_grace_seconds: float = 12.0

    # Audio probe (FFmpeg)
    audio_probe_interval_seconds: float = 20.0
    audio_probe_duration_seconds: float = 3.0
    audio_probe_timeout_seconds: float = 15.0
    audio_silence_db: float = -60.0
    audio_silent_confirmations: int = 2
    audio_probe_enabled: bool = True
    ffmpeg_binary: str | None = None

    # Streamlink capture
    stream_quality: str = "720p"

    # Proof screenshots
    jpeg_quality: int = 80
    proof_max_width: int = 1280

    # Webhook callback
    webhook_url: str | None = None
    webhook_secret: str | None = None
    webhook_timeout_seconds: float = 10.0
    webhook_max_attempts: int = 3
    webhook_retry_base_seconds: float = 0.5

    # Game templates
    games_config_path: str = field(default_factory=lambda: str(SERVICE_DIR / "games_config.json"))

    @classmethod
    def from_env(cls, *, load_env_file: bool = True) -> "Settings":
        if load_env_file:
            load_dotenv()
        settings = cls(
            host=_env_str("HOST", cls.host) or "0.0.0.0",
            port=_env_int("PORT", cls.port),
            worker_secret=_env_str("AI_WORKER_SECRET", cls.worker_secret) or "",
            max_concurrent_matches=_env_int("MAX_CONCURRENT_MATCHES", cls.max_concurrent_matches),
            proofs_dir=_env_str("PROOFS_DIR", cls.proofs_dir) or "./proofs",
            retention_days=_env_float("RETENTION_DAYS", cls.retention_days),
            cleanup_interval_hours=_env_float("CLEANUP_INTERVAL_HOURS", cls.cleanup_interval_hours),
            ocr_backend=(_env_str("OCR_BACKEND", cls.ocr_backend) or "easyocr").lower(),
            ocr_languages=_env_str("OCR_LANGUAGES", cls.ocr_languages) or "en",
            ocr_gpu=_env_optional_bool("OCR_GPU", cls.ocr_gpu),
            ocr_confidence_gate=_env_float("OCR_CONFIDENCE_GATE", cls.ocr_confidence_gate),
            ocr_stable_frames=_env_int("OCR_STABLE_FRAMES", cls.ocr_stable_frames),
            sample_interval_seconds=_env_float("SAMPLE_INTERVAL_SECONDS", cls.sample_interval_seconds),
            fast_sample_interval_seconds=_env_float(
                "FAST_SAMPLE_INTERVAL_SECONDS", cls.fast_sample_interval_seconds
            ),
            fast_progress_threshold=_env_float("FAST_PROGRESS_THRESHOLD", cls.fast_progress_threshold),
            pre_match_window_seconds=_env_float("PRE_MATCH_WINDOW_SECONDS", cls.pre_match_window_seconds),
            frozen_frame_seconds=_env_float("FROZEN_FRAME_SECONDS", cls.frozen_frame_seconds),
            scene_cut_threshold=_env_float("SCENE_CUT_THRESHOLD", cls.scene_cut_threshold),
            scene_cut_min_gap_seconds=_env_float("SCENE_CUT_MIN_GAP_SECONDS", cls.scene_cut_min_gap_seconds),
            frame_timeout_seconds=_env_float("FRAME_TIMEOUT_SECONDS", cls.frame_timeout_seconds),
            stream_connect_timeout_seconds=_env_float(
                "STREAM_CONNECT_TIMEOUT_SECONDS", cls.stream_connect_timeout_seconds
            ),
            offline_retry_seconds=_env_float("OFFLINE_RETRY_SECONDS", cls.offline_retry_seconds),
            max_wager_duration_seconds=_env_float("MAX_WAGER_DURATION_SECONDS", cls.max_wager_duration_seconds),
            final_grace_seconds=_env_float("FINAL_GRACE_SECONDS", cls.final_grace_seconds),
            audio_probe_interval_seconds=_env_float(
                "AUDIO_PROBE_INTERVAL_SECONDS", cls.audio_probe_interval_seconds
            ),
            audio_probe_duration_seconds=_env_float(
                "AUDIO_PROBE_DURATION_SECONDS", cls.audio_probe_duration_seconds
            ),
            audio_probe_timeout_seconds=_env_float(
                "AUDIO_PROBE_TIMEOUT_SECONDS", cls.audio_probe_timeout_seconds
            ),
            audio_silence_db=_env_float("AUDIO_SILENCE_DB", cls.audio_silence_db),
            audio_silent_confirmations=_env_int("AUDIO_SILENT_CONFIRMATIONS", cls.audio_silent_confirmations),
            audio_probe_enabled=_env_bool("AUDIO_PROBE_ENABLED", cls.audio_probe_enabled),
            ffmpeg_binary=_env_str("FFMPEG_BINARY", cls.ffmpeg_binary),
            stream_quality=_env_str("STREAM_QUALITY", cls.stream_quality) or "720p",
            jpeg_quality=_env_int("JPEG_QUALITY", cls.jpeg_quality),
            proof_max_width=_env_int("PROOF_MAX_WIDTH", cls.proof_max_width),
            webhook_url=_env_str("WEBHOOK_URL", cls.webhook_url),
            webhook_secret=_env_str("WEBHOOK_SECRET", cls.webhook_secret),
            webhook_timeout_seconds=_env_float("WEBHOOK_TIMEOUT_SECONDS", cls.webhook_timeout_seconds),
            webhook_max_attempts=_env_int("WEBHOOK_MAX_ATTEMPTS", cls.webhook_max_attempts),
            webhook_retry_base_seconds=_env_float(
                "WEBHOOK_RETRY_BASE_SECONDS", cls.webhook_retry_base_seconds
            ),
            games_config_path=_env_str("GAMES_CONFIG_PATH", str(SERVICE_DIR / "games_config.json"))
            or str(SERVICE_DIR / "games_config.json"),
        )
        settings.validate()
        return settings

    def validate(self) -> None:
        if self.max_concurrent_matches < 1:
            raise ValueError("MAX_CONCURRENT_MATCHES must be at least 1")
        if self.retention_days <= 0:
            raise ValueError("RETENTION_DAYS must be positive")
        if self.cleanup_interval_hours <= 0:
            raise ValueError("CLEANUP_INTERVAL_HOURS must be positive")
        if not 0.0 <= self.ocr_confidence_gate <= 1.0:
            raise ValueError("OCR_CONFIDENCE_GATE must be between 0 and 1")
        if self.ocr_stable_frames < 1:
            raise ValueError("OCR_STABLE_FRAMES must be at least 1")
        if self.sample_interval_seconds <= 0 or self.fast_sample_interval_seconds <= 0:
            raise ValueError("Sample intervals must be positive")
        if self.fast_sample_interval_seconds > self.sample_interval_seconds:
            raise ValueError("FAST_SAMPLE_INTERVAL_SECONDS cannot exceed SAMPLE_INTERVAL_SECONDS")
        if not 0.0 < self.fast_progress_threshold <= 1.0:
            raise ValueError("FAST_PROGRESS_THRESHOLD must be between 0 and 1")
        if self.pre_match_window_seconds < 0:
            raise ValueError("PRE_MATCH_WINDOW_SECONDS cannot be negative")
        if self.frozen_frame_seconds <= 0:
            raise ValueError("FROZEN_FRAME_SECONDS must be positive")
        if self.frame_timeout_seconds <= 0:
            raise ValueError("FRAME_TIMEOUT_SECONDS must be positive")
        if self.stream_connect_timeout_seconds < 0:
            raise ValueError("STREAM_CONNECT_TIMEOUT_SECONDS cannot be negative")
        if self.offline_retry_seconds <= 0:
            raise ValueError("OFFLINE_RETRY_SECONDS must be positive")
        if self.max_wager_duration_seconds <= 0:
            raise ValueError("MAX_WAGER_DURATION_SECONDS must be positive")
        if self.final_grace_seconds < 0:
            raise ValueError("FINAL_GRACE_SECONDS cannot be negative")
        if self.audio_probe_interval_seconds <= 0:
            raise ValueError("AUDIO_PROBE_INTERVAL_SECONDS must be positive")
        if self.audio_probe_duration_seconds <= 0:
            raise ValueError("AUDIO_PROBE_DURATION_SECONDS must be positive")
        if self.audio_silent_confirmations < 1:
            raise ValueError("AUDIO_SILENT_CONFIRMATIONS must be at least 1")
        if not 1 <= self.jpeg_quality <= 100:
            raise ValueError("JPEG_QUALITY must be between 1 and 100")
        if self.proof_max_width < 64:
            raise ValueError("PROOF_MAX_WIDTH must be at least 64")
        if self.webhook_max_attempts < 1:
            raise ValueError("WEBHOOK_MAX_ATTEMPTS must be at least 1")
        if self.ocr_backend not in {"easyocr", "paddleocr"}:
            raise ValueError("OCR_BACKEND must be 'easyocr' or 'paddleocr'")

    @property
    def proofs_path(self) -> Path:
        return Path(self.proofs_dir).expanduser()

    @property
    def languages(self) -> list[str]:
        return [item.strip() for item in self.ocr_languages.split(",") if item.strip()] or ["en"]
