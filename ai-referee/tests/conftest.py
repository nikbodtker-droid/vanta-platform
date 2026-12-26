"""Shared pytest fixtures and deterministic fakes for the AI referee tests."""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np
import pytest

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from config import Settings  # noqa: E402
from ocr_readers import OCRToken  # noqa: E402
from stream_worker import AudioProbeResult, StreamInfo  # noqa: E402


def tok(
    text: str,
    conf: float = 0.98,
    x1: float = 0.0,
    y1: float = 0.0,
    x2: float = 80.0,
    y2: float = 20.0,
) -> OCRToken:
    return OCRToken(text=text, confidence=conf, x1=x1, y1=y1, x2=x2, y2=y2)


def words_tokens(
    words: list[str] | str,
    conf: float = 0.98,
    *,
    y1: float = 5.0,
    height: float = 20.0,
    char_width: float = 12.0,
    gap: float = 10.0,
    x_start: float = 4.0,
) -> list[OCRToken]:
    """Lay out words left-to-right on one line as OCR tokens."""
    if isinstance(words, str):
        words = words.split()
    tokens: list[OCRToken] = []
    x = x_start
    for word in words:
        width = max(char_width, len(word) * char_width * 0.62)
        tokens.append(tok(word, conf, x, y1, x + width, y1 + height))
        x += width + gap
    return tokens


class FakeOCREngine:
    """OCR engine whose output is supplied by a test responder callable."""

    def __init__(self, responder: Callable[[np.ndarray], list[OCRToken]] | None = None) -> None:
        self.responder = responder or (lambda image: [])
        self.calls: list[tuple[int, ...]] = []
        self.ready_calls = 0
        self._lock = threading.Lock()

    def ensure_ready(self) -> None:
        self.ready_calls += 1

    def read(self, image: np.ndarray) -> list[OCRToken]:
        with self._lock:
            self.calls.append(tuple(image.shape))
            return list(self.responder(image))


class FakeResolver:
    def __init__(self, offline_channels: set[str] | None = None) -> None:
        self.offline_channels = {c.lower() for c in (offline_channels or set())}
        self.calls: list[str] = []

    def resolve(self, stream_url: str) -> StreamInfo:
        self.calls.append(stream_url)
        channel = stream_url.rstrip("/").rsplit("/", 1)[-1].split("?")[0]
        if channel.lower() in self.offline_channels:
            return StreamInfo(live=False, channel=channel, error="Channel is offline (fake).")
        return StreamInfo(
            live=True,
            channel=channel,
            hls_url=f"http://fake.local/{channel}/index.m3u8",
            title="Fake live stream",
            viewer_count=7,
            source="fake-resolver",
        )


class FakeFrameSource:
    """Background source that emits frames produced by ``provider()``."""

    def __init__(
        self,
        provider: Callable[[], np.ndarray] | None = None,
        *,
        name: str = "fake",
        interval: float = 0.004,
    ) -> None:
        self.provider = provider
        self.name = name
        self.interval = interval
        self.connected = True
        self.offline = False
        self.error: str | None = None
        self.started = False
        self.stopped = False
        self._running = False
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self._frame: np.ndarray | None = None
        self._ts: float | None = None
        self._seq = 0
        self._default_frame = np.zeros((360, 640, 3), dtype=np.uint8)

    def start(self) -> None:
        self.started = True
        self._running = True
        self._thread = threading.Thread(target=self._run, name=f"fake-capture-{self.name}", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while self._running:
            frame = self.provider() if self.provider is not None else self._default_frame
            if frame is None:
                self.offline = True
                self.connected = False
            else:
                self.offline = False
                self.connected = True
                with self._lock:
                    self._seq += 1
                    self._frame = frame
                    self._ts = time.time()
            time.sleep(self.interval)

    def latest(self) -> tuple[np.ndarray, float, int] | None:
        with self._lock:
            if self._frame is None or self._ts is None:
                return None
            return self._frame, self._ts, self._seq

    def stop(self) -> None:
        self.stopped = True
        self._running = False
        if self._thread is not None:
            self._thread.join(timeout=0.5)


class FakeAudioProbe:
    def __init__(self, silent: bool = False, available: bool = True, error: str | None = None) -> None:
        self.silent = silent
        self.available = available
        self.error = error
        self.calls = 0

    def probe_sync(self, stream_url: str, duration: float = 3.0, timeout: float = 15.0) -> AudioProbeResult:
        self.calls += 1
        if not self.available:
            return AudioProbeResult(
                available=False,
                error=self.error or "audio unavailable",
                probed_at=time.time(),
                duration_seconds=duration,
            )
        return AudioProbeResult(
            available=True,
            silent=self.silent,
            mean_db=-80.0 if self.silent else -18.0,
            max_db=-80.0 if self.silent else -3.0,
            probed_at=time.time(),
            duration_seconds=duration,
        )


@pytest.fixture
def make_settings(tmp_path):
    def factory(**overrides: Any) -> Settings:
        defaults: dict[str, Any] = {
            "host": "127.0.0.1",
            "port": 0,
            "worker_secret": "test-worker-secret",
            "max_concurrent_matches": 4,
            "proofs_dir": str(tmp_path / "proofs"),
            "retention_days": 7.0,
            "cleanup_interval_hours": 6.0,
            "ocr_backend": "easyocr",
            "ocr_languages": "en",
            "ocr_gpu": False,
            "ocr_confidence_gate": 0.90,
            "ocr_stable_frames": 3,
            "sample_interval_seconds": 0.02,
            "fast_sample_interval_seconds": 0.01,
            "fast_progress_threshold": 0.80,
            "pre_match_window_seconds": 0.03,
            "frozen_frame_seconds": 30.0,
            "scene_cut_threshold": 45.0,
            "scene_cut_min_gap_seconds": 2.0,
            "frame_timeout_seconds": 0.6,
            "stream_connect_timeout_seconds": 0.25,
            "offline_retry_seconds": 0.05,
            "max_wager_duration_seconds": 20.0,
            "final_grace_seconds": 0.08,
            "audio_probe_enabled": False,
            "audio_probe_interval_seconds": 0.05,
            "audio_probe_duration_seconds": 0.1,
            "audio_probe_timeout_seconds": 2.0,
            "audio_silence_db": -60.0,
            "audio_silent_confirmations": 2,
            "jpeg_quality": 80,
            "proof_max_width": 640,
            "webhook_max_attempts": 3,
            "webhook_retry_base_seconds": 0.005,
            "webhook_timeout_seconds": 2.0,
        }
        defaults.update(overrides)
        settings = Settings(**defaults)
        settings.validate()
        return settings

    return factory
