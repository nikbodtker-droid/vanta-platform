"""Stream capture, integrity checks, per-player vision analysis and match orchestration.

Layer 3 worker pipeline (one ``RefereeWorker`` per active match, two concurrent
player stream loops per match):

  Streamlink resolve -> OpenCV in-memory frame capture -> PlayerAnalyzer
  (static counters, confirmed banners, scoreboard rows, gamertag, HUD check,
  VICTORY/DEFEAT/final placement) -> RulesEngine -> AI result + proof JPEGs
  -> webhook callback (delivered by main.py).

FFmpeg audio probing runs beside each live stream to detect muted/silent audio.
Frames are never written as video files; only compressed proof screenshots are
saved to ``./proofs/{match_id}/``.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import os
import re
import shutil
import subprocess
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable

import cv2
import numpy as np

from cleanup_worker import ProofRecorder
from config import Settings
from models import WagerJob
from ocr_readers import (
    GAMERTAG_MATCH_THRESHOLD,
    GAMERTAG_STABLE_FRAMES,
    BannerTracker,
    CounterReader,
    MatchEndDetector,
    ROI,
    ScoreboardReader,
    TemporalSmoother,
    canonical_gamertag,
    contract_type_matches,
    filter_tokens,
    gamertag_similarity,
    merge_preprocess,
    min_confidence,
    read_active_contract_box,
    read_text_region,
)
from rules_engine import RuleEvaluation, RulesEngine, iso_time
from twitch_auth import extract_channel

logger = logging.getLogger("ai_referee.worker")

SLOTS: tuple[str, str] = ("player1", "player2")
GFACE_REASONS = {
    "missing_verified_stats",
    "missing_banner_confirmation",
    "banner_without_score_condition",
}


# ---------------------------------------------------------------------------
# Stream resolution + capture + audio probing
# ---------------------------------------------------------------------------
@dataclass
class StreamInfo:
    live: bool
    channel: str | None = None
    hls_url: str | None = None
    title: str | None = None
    viewer_count: int | None = None
    source: str = "streamlink"
    error: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "live": self.live,
            "channel": self.channel,
            "hls_url": self.hls_url,
            "title": self.title,
            "viewer_count": self.viewer_count,
            "source": self.source,
            "error": self.error,
        }


class StreamlinkResolver:
    """Resolve a public Twitch URL to an HLS ``.m3u8`` URL with Streamlink."""

    def __init__(self, quality: str = "720p") -> None:
        self.quality = quality or "720p"

    def _pick_quality(self, streams: dict[str, Any]) -> str:
        if self.quality in streams:
            return self.quality
        # Prefer the closest lower resolution when the exact quality is absent.
        wanted = re.match(r"(\d+)p", self.quality)
        if wanted:
            target = int(wanted.group(1))
            numeric: list[tuple[int, str]] = []
            for key in streams:
                match = re.match(r"(\d+)p", key)
                if match:
                    numeric.append((int(match.group(1)), key))
            lower = [item for item in numeric if item[0] <= target]
            if lower:
                return max(lower, key=lambda item: item[0])[1]
            if numeric:
                return min(numeric, key=lambda item: item[0])[1]
        for fallback in ("720p", "720p60", "best", "worst"):
            if fallback in streams:
                return fallback
        return next(iter(streams.keys()))

    def resolve(self, stream_url: str) -> StreamInfo:
        # Part 4: recorded Twitch VODs (https://www.twitch.tv/videos/<id>) are
        # resolved with Streamlink exactly like live channels.
        vod_match = re.search(r"twitch\.tv/videos/(\d+)", str(stream_url or ""), re.IGNORECASE)
        video_id = vod_match.group(1) if vod_match else None
        channel = None if video_id else extract_channel(stream_url)
        if not channel and not video_id:
            return StreamInfo(live=False, channel=None, error="INVALID_TWITCH_URL")
        try:
            import streamlink  # type: ignore
        except Exception as exc:
            return StreamInfo(
                live=False,
                channel=channel or f"vod:{video_id}",
                error=f"streamlink is not installed: {exc}",
            )
        canonical = f"https://www.twitch.tv/videos/{video_id}" if video_id else f"https://www.twitch.tv/{channel}"
        try:
            session = streamlink.Streamlink()
            try:
                session.set_option("http-timeout", 10.0)
            except Exception:
                pass
            streams = session.streams(canonical)
            if not streams:
                return StreamInfo(
                    live=False,
                    channel=channel or (f"vod:{video_id}" if video_id else None),
                    error=(
                        "Twitch VOD is unavailable or deleted (404 Gone)."
                        if video_id
                        else "Stream is offline or unavailable on Twitch."
                    ),
                )
            quality = self._pick_quality(streams)
            stream = streams[quality]
            hls_url = stream.to_url()
            metadata: dict[str, Any] = {}
            try:
                raw_meta = getattr(stream, "metadata", None)
                if isinstance(raw_meta, dict):
                    metadata = raw_meta
            except Exception:
                metadata = {}
            return StreamInfo(
                live=True,
                channel=channel or (f"vod:{video_id}" if video_id else None),
                hls_url=hls_url,
                title=metadata.get("title") or metadata.get("category"),
                viewer_count=metadata.get("viewer_count"),
                source=f"streamlink:vod:{quality}" if video_id else f"streamlink:{quality}",
            )
        except Exception as exc:
            return StreamInfo(live=False, channel=channel or (f"vod:{video_id}" if video_id else None), error=f"Streamlink resolve failed: {exc}")


class OpenCVFrameSource:
    """Continuously reads frames from an HLS URL into memory (latest frame only)."""

    def __init__(
        self,
        url: str,
        *,
        name: str = "stream",
        retry_delay: float = 1.0,
        reconnect_attempts: int | None = None,
    ) -> None:
        self.url = url
        self.name = name
        self.retry_delay = retry_delay
        self.reconnect_attempts = reconnect_attempts
        self._lock = __import__("threading").Lock()
        self._running = False
        self._thread: Any = None
        self._cap: Any = None
        self._latest_frame: np.ndarray | None = None
        self._latest_timestamp: float | None = None
        self._sequence = 0
        self.connected = False
        self.offline = False
        self.error: str | None = None
        self.ever_connected = False

    def start(self) -> None:
        if self._running:
            return
        import threading

        self._running = True
        self._thread = threading.Thread(target=self._run, name=f"capture-{self.name}", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._running = False
        with self._lock:
            cap = self._cap
        if cap is not None:
            try:
                cap.release()
            except Exception:
                pass
        thread = self._thread
        if thread is not None:
            thread.join(timeout=0.5)

    def latest(self) -> tuple[np.ndarray, float, int] | None:
        with self._lock:
            if self._latest_frame is None or self._latest_timestamp is None:
                return None
            return self._latest_frame, self._latest_timestamp, self._sequence

    def _open_capture(self) -> Any:
        cap = cv2.VideoCapture(self.url, cv2.CAP_FFMPEG)
        for prop_name, value in (
            ("CAP_PROP_BUFFERSIZE", 1),
            ("CAP_PROP_OPEN_TIMEOUT_MSEC", 10000),
            ("CAP_PROP_READ_TIMEOUT_MSEC", 10000),
        ):
            prop = getattr(cv2, prop_name, None)
            if prop is not None:
                try:
                    cap.set(prop, value)
                except Exception:
                    pass
        return cap

    def _run(self) -> None:  # pragma: no cover - needs a live OpenCV HLS capture
        attempts_without_frame = 0
        while self._running:
            cap = self._open_capture()
            with self._lock:
                self._cap = cap
            if not cap.isOpened():
                self.connected = False
                self.offline = True
                self.error = "Could not open HLS stream with OpenCV/FFmpeg."
                cap.release()
                attempts_without_frame += 1
                if self.reconnect_attempts is not None and attempts_without_frame >= self.reconnect_attempts:
                    logger.warning("Capture %s giving up: %s", self.name, self.error)
                    return
                time.sleep(self.retry_delay)
                continue
            got_frame = False
            while self._running:
                ok, frame = cap.read()
                if not ok or frame is None:
                    break
                got_frame = True
                attempts_without_frame = 0
                with self._lock:
                    self._latest_frame = frame
                    self._latest_timestamp = time.time()
                    self._sequence += 1
                self.connected = True
                self.ever_connected = True
                self.offline = False
                self.error = None
            with self._lock:
                self._cap = None
            try:
                cap.release()
            except Exception:
                pass
            self.connected = False
            if got_frame:
                attempts_without_frame = 0
                self.error = "Stream read failed; reconnecting."
            else:
                attempts_without_frame += 1
                self.error = "No frames from stream; reconnecting."
            self.offline = True
            if not self._running:
                return
            if self.reconnect_attempts is not None and attempts_without_frame >= self.reconnect_attempts:
                logger.warning("Capture %s giving up: %s", self.name, self.error)
                return
            time.sleep(self.retry_delay)


@dataclass
class AudioProbeResult:
    available: bool
    silent: bool | None = None
    mean_db: float | None = None
    max_db: float | None = None
    error: str | None = None
    probed_at: float = 0.0
    duration_seconds: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "silent": self.silent,
            "mean_db": self.mean_db,
            "max_db": self.max_db,
            "error": self.error,
            "probed_at": self.probed_at,
            "duration_seconds": self.duration_seconds,
        }


class FFmpegAudioProbe:
    """Probe active game audio with FFmpeg ``volumedetect`` on a short stream segment."""

    MEAN_RE = re.compile(r"mean_volume:\s*(-?[\d.]+)\s*dB", re.IGNORECASE)
    MAX_RE = re.compile(r"max_volume:\s*(-?[\d.]+)\s*dB", re.IGNORECASE)

    def __init__(self, *, binary: str | None = None, silence_db: float = -60.0) -> None:
        self.binary = binary
        self.silence_db = float(silence_db)
        self._resolved_binary: str | None = None
        self._resolve_checked = False

    def find_binary(self) -> str | None:
        if self._resolve_checked:
            return self._resolved_binary
        self._resolve_checked = True
        candidates: list[str] = []
        if self.binary:
            candidates.append(self.binary)
        env_binary = os.environ.get("FFMPEG_BINARY")
        if env_binary:
            candidates.append(env_binary)
        which = shutil.which("ffmpeg")
        if which:
            candidates.append(which)
        try:  # imageio-ffmpeg ships a static FFmpeg binary as a fallback.
            import imageio_ffmpeg  # type: ignore

            candidates.append(imageio_ffmpeg.get_ffmpeg_exe())
        except Exception:
            pass
        for candidate in candidates:
            if candidate and (os.path.isfile(candidate) or shutil.which(candidate)):
                resolved = shutil.which(candidate) or candidate
                if os.path.isfile(resolved):
                    self._resolved_binary = resolved
                    return resolved
        self._resolved_binary = None
        return None

    def probe_sync(
        self,
        stream_url: str,
        duration: float = 3.0,
        timeout: float = 15.0,
    ) -> AudioProbeResult:
        started = time.time()
        binary = self.find_binary()
        if not binary:
            return AudioProbeResult(
                available=False,
                error="FFmpeg binary not found (install ffmpeg or imageio-ffmpeg).",
                probed_at=started,
                duration_seconds=duration,
            )
        cmd = [
            binary,
            "-hide_banner",
            "-nostdin",
            "-nostats",
            "-t",
            f"{float(duration):.2f}",
            "-i",
            stream_url,
            "-vn",
            "-af",
            "volumedetect",
            "-f",
            "null",
            "null",
        ]
        try:
            completed = subprocess.run(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=float(timeout),
                check=False,
            )
        except subprocess.TimeoutExpired:
            return AudioProbeResult(
                available=False,
                error="FFmpeg audio probe timed out.",
                probed_at=started,
                duration_seconds=duration,
            )
        except Exception as exc:
            return AudioProbeResult(
                available=False,
                error=f"FFmpeg audio probe failed: {exc}",
                probed_at=started,
                duration_seconds=duration,
            )
        stderr = completed.stderr.decode("utf-8", errors="replace")
        mean_match = self.MEAN_RE.search(stderr)
        max_match = self.MAX_RE.search(stderr)
        if not mean_match and not max_match:
            tail = stderr.strip().splitlines()[-2:] if stderr.strip() else []
            return AudioProbeResult(
                available=False,
                error="FFmpeg did not report volume levels: " + " | ".join(tail)[:300],
                probed_at=started,
                duration_seconds=duration,
            )
        mean_db = float(mean_match.group(1)) if mean_match else None
        max_db = float(max_match.group(1)) if max_match else None
        loudness = max_db if max_db is not None else mean_db
        silent = bool(loudness is not None and loudness <= self.silence_db)
        return AudioProbeResult(
            available=True,
            silent=silent,
            mean_db=mean_db,
            max_db=max_db,
            error=None,
            probed_at=time.time(),
            duration_seconds=duration,
        )


# ---------------------------------------------------------------------------
# PlayerAnalyzer: all local vision readers for one player's stream
# ---------------------------------------------------------------------------
class PlayerAnalyzer:
    """Synchronous frame analyzer for one player.  Used inside a worker thread."""

    def __init__(
        self,
        slot: str,
        game_name: str,
        game_cfg: dict[str, Any],
        wager_config: dict[str, Any],
        expected_gamertag: str,
        ocr_engine: Any,
        settings: Settings,
        proofs: ProofRecorder,
        *,
        contract_type: str | None = None,
        pre_match_window_seconds: float | None = None,
    ) -> None:
        if slot not in SLOTS:
            raise ValueError(f"slot must be one of {SLOTS}")
        self.slot = slot
        self.game_name = game_name
        self.game_cfg = game_cfg
        self.wager_config = wager_config
        self.expected_gamertag = expected_gamertag.strip()
        if not self.expected_gamertag:
            raise ValueError(f"{slot} gamertag is required")
        self.ocr_engine = ocr_engine
        self.settings = settings
        self.proofs = proofs
        self.confidence_gate = float(settings.ocr_confidence_gate)
        self.stable_frames = int(settings.ocr_stable_frames)
        self.default_preprocess = game_cfg.get("preprocess") or {}
        self.contract_type = contract_type
        self.locked = False

        # Static HUD counters.
        counters_cfg = game_cfg.get("static_counters") or []
        self.counters: dict[str, CounterReader] = {}
        for counter_cfg in counters_cfg:
            reader = CounterReader(
                counter_cfg,
                ocr_engine,
                confidence_gate=self.confidence_gate,
                stable_frames=self.stable_frames,
                default_preprocess=self.default_preprocess,
            )
            if reader.metric in self.counters:
                raise ValueError(f"Duplicate static counter metric: {reader.metric}")
            self.counters[reader.metric] = reader

        # Confirmed event banners.
        banners_cfg = game_cfg.get("event_banners") or {}
        self.banners: dict[str, BannerTracker] = {}
        self.event_counts: dict[str, int] = {}
        for name, banner_cfg in banners_cfg.items():
            tracker = BannerTracker(
                name,
                banner_cfg,
                ocr_engine,
                confidence_gate=self.confidence_gate,
                stable_frames=self.stable_frames,
                default_preprocess=self.default_preprocess,
                default_cooldown_seconds=15.0,
            )
            self.banners[name] = tracker
            if tracker.metric:
                self.event_counts.setdefault(tracker.metric, 0)
        self.last_active_contract: dict[str, dict[str, Any]] = {}

        # Row-based scoreboard + match-end detector.
        scoreboard_cfg = game_cfg.get("scoreboard") or {}
        self.scoreboard = ScoreboardReader(
            scoreboard_cfg,
            ocr_engine,
            confidence_gate=self.confidence_gate,
            stable_frames=self.stable_frames,
            default_preprocess=self.default_preprocess,
        )
        self.match_end = MatchEndDetector(
            game_cfg.get("match_end") or {},
            ocr_engine,
            confidence_gate=self.confidence_gate,
            stable_frames=self.stable_frames,
            default_preprocess=self.default_preprocess,
        )

        # Gamertag regions.
        self.gamertag_regions: list[dict[str, Any]] = []
        for index, region in enumerate(game_cfg.get("gamertag_regions") or []):
            if not region.get("roi"):
                continue
            ROI.from_dict(region["roi"])  # validate early
            parsed = dict(region)
            parsed["name"] = str(region.get("name") or f"gamertag_region_{index}")
            parsed["location"] = str(region.get("location") or "unknown")
            parsed["slot"] = bool(
                region.get("slot", parsed["location"] in {"lobby", "squad_hud", "scoreboard"})
            )
            self.gamertag_regions.append(parsed)
        self.region_smoothers: dict[str, TemporalSmoother] = {
            region["name"]: TemporalSmoother(GAMERTAG_STABLE_FRAMES)
            for region in self.gamertag_regions
        }

        # Pre-match HUD visibility check.
        pre_cfg = game_cfg.get("pre_match_hud") or {}
        self.hud_required: list[str] = list(pre_cfg.get("required_metrics") or [])
        for metric in self.hud_required:
            if metric not in self.counters:
                raise ValueError(
                    f"pre_match_hud metric {metric!r} is not a static counter for game {game_name!r}"
                )
        window = (
            float(pre_match_window_seconds)
            if pre_match_window_seconds is not None
            else float(settings.pre_match_window_seconds)
        )
        self.pre_match_window_seconds = max(0.0, min(30.0, window))
        self.hud_readable: set[str] = set()
        self.hud_blocked = False
        self.hud_complete = len(self.hud_required) == 0
        self.hud_window_elapsed = len(self.hud_required) == 0
        self.hud_blocked_logged = False

        # Verified live state.
        self.first_frame_at: float | None = None
        self.frame_index = 0
        self.verified_metrics: dict[str, int | float] = {}
        self.metric_confidences: dict[str, float] = {}
        for metric in self.event_counts:
            self.verified_metrics[metric] = 0
            self.metric_confidences[metric] = 1.0

        self.gamertag_verified = False
        self.gamertag_verified_at: float | None = None
        self.gamertag_verified_region: str | None = None
        self.gamertag_similarity_best = 0.0
        self.gamertag_mismatch = False
        self.gamertag_mismatch_details: dict[str, Any] | None = None
        self.gamertag_verified_proof: str | None = None
        self.gamertag_mismatch_proof: str | None = None

        # End/final state.
        self.end_signal: dict[str, Any] | None = None
        self._reported_end_key: tuple[Any, ...] | None = None
        self.last_scoreboard_reading: dict[str, Any] | None = None
        self.last_banner_reads: dict[str, dict[str, Any]] = {}
        self.ocr_errors = 0
        self.events: deque[dict[str, Any]] = deque(maxlen=100)

        # Frame-integrity state.
        self._last_frame_hash: str | None = None
        self._same_hash_since: float | None = None
        self.frozen = False
        self._previous_thumb: np.ndarray | None = None
        self._last_scene_cut_at: float | None = None
        self.scene_cuts: list[dict[str, Any]] = []

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------
    def lock_state(self) -> None:
        self.locked = True

    def _event(self, event_type: str, timestamp: float, **payload: Any) -> dict[str, Any]:
        entry = {"type": event_type, "slot": self.slot, "timestamp": timestamp, **payload}
        self.events.append(entry)
        return entry

    def _frame_integrity(self, frame: np.ndarray, timestamp: float) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        new_events: list[dict[str, Any]] = []
        try:
            gray = frame
            if gray.ndim == 3:
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            small = cv2.resize(gray, (16, 16), interpolation=cv2.INTER_AREA)
            frame_hash = hashlib.sha1(small.tobytes()).hexdigest()[:20]
        except Exception:
            frame_hash = ""

        frozen_triggered = False
        if frame_hash:
            if self._last_frame_hash is None:
                self._last_frame_hash = frame_hash
                self._same_hash_since = timestamp
            elif frame_hash == self._last_frame_hash:
                if self._same_hash_since is None:
                    self._same_hash_since = timestamp
                if (
                    not self.frozen
                    and timestamp - (self._same_hash_since or timestamp) >= self.settings.frozen_frame_seconds
                ):
                    self.frozen = True
                    frozen_triggered = True
                    new_events.append(
                        self._event(
                            "frozen_stream",
                            timestamp,
                            frozen_seconds=round(timestamp - (self._same_hash_since or timestamp), 2),
                            frame_hash=frame_hash,
                        )
                    )
            else:
                self._last_frame_hash = frame_hash
                self._same_hash_since = timestamp

        scene_cut_event: dict[str, Any] | None = None
        try:
            thumb_gray = gray if gray.ndim == 2 else cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            thumb = cv2.resize(thumb_gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
            if self._previous_thumb is not None:
                delta = float(np.mean(np.abs(thumb - self._previous_thumb)))
                gap_ok = (
                    self._last_scene_cut_at is None
                    or timestamp - self._last_scene_cut_at >= self.settings.scene_cut_min_gap_seconds
                )
                if delta >= self.settings.scene_cut_threshold and gap_ok:
                    self._last_scene_cut_at = timestamp
                    scene_cut_event = {"timestamp": timestamp, "delta": round(delta, 2)}
                    self.scene_cuts.append(scene_cut_event)
                    if len(self.scene_cuts) > 100:
                        self.scene_cuts = self.scene_cuts[-100:]
                    new_events.append(self._event("scene_cut", timestamp, delta=scene_cut_event["delta"]))
            self._previous_thumb = thumb
        except Exception:
            pass

        result = {
            "frame_hash": frame_hash,
            "frozen": self.frozen,
            "frozen_triggered": frozen_triggered,
            "scene_cut": scene_cut_event is not None,
            "scene_cut_event": scene_cut_event,
            "scene_cuts_count": len(self.scene_cuts),
        }
        return result, new_events

    def _gamertag_snapshot(self) -> dict[str, Any]:
        return {
            "expected": self.expected_gamertag,
            "verified": self.gamertag_verified,
            "verified_at": self.gamertag_verified_at,
            "verified_region": self.gamertag_verified_region,
            "mismatch": self.gamertag_mismatch,
            "mismatch_details": self.gamertag_mismatch_details,
            "best_similarity": round(self.gamertag_similarity_best, 4),
            "threshold": GAMERTAG_MATCH_THRESHOLD,
            "verified_proof": self.gamertag_verified_proof,
            "mismatch_proof": self.gamertag_mismatch_proof,
        }

    def _hud_snapshot(self) -> dict[str, Any]:
        unreadable = [metric for metric in self.hud_required if metric not in self.hud_readable]
        warning: dict[str, Any] | None = None
        if self.hud_blocked:
            warning = {
                "code": "hud_blocked",
                "message": (
                    "Required HUD boxes are unreadable or covered. Make sure the game HUD is visible "
                    "and not covered by a webcam or overlay, then restart/continue the stream."
                ),
                "unreadable_metrics": unreadable,
                "window_seconds": self.pre_match_window_seconds,
                "readable_metrics": sorted(self.hud_readable),
            }
        return {
            "required_metrics": list(self.hud_required),
            "readable_metrics": sorted(self.hud_readable),
            "unreadable_metrics": unreadable,
            "window_seconds": self.pre_match_window_seconds,
            "window_elapsed": self.hud_window_elapsed,
            "complete": self.hud_complete,
            "blocked": self.hud_blocked,
            "warning": warning,
        }

    def _mark_gamertag_verified(
        self,
        frame: np.ndarray,
        timestamp: float,
        region_name: str,
        location: str,
        observed_text: str,
        similarity: float,
        confidence: float,
        new_events: list[dict[str, Any]],
        *,
        proof_roi: ROI | dict[str, Any] | None = None,
    ) -> None:
        if similarity > self.gamertag_similarity_best:
            self.gamertag_similarity_best = similarity
        if not self.gamertag_verified:
            self.gamertag_verified = True
            self.gamertag_verified_at = timestamp
            self.gamertag_verified_region = region_name
            path = self.proofs.save_once(
                f"gamertag_{self.slot}",
                frame,
                f"gamertag_check_{self.slot}",
                timestamp=timestamp,
                roi=proof_roi,
            )
            self.gamertag_verified_proof = path
            new_events.append(
                self._event(
                    "gamertag_verified",
                    timestamp,
                    region=region_name,
                    location=location,
                    observed_text=observed_text,
                    similarity=round(similarity, 4),
                    confidence=round(confidence, 4),
                    proof=path,
                )
            )

    def _mark_gamertag_mismatch(
        self,
        frame: np.ndarray,
        timestamp: float,
        region_name: str,
        location: str,
        observed_text: str,
        similarity: float,
        confidence: float,
        new_events: list[dict[str, Any]],
    ) -> None:
        if self.gamertag_mismatch:
            return
        self.gamertag_mismatch = True
        details = {
            "region": region_name,
            "location": location,
            "observed_text": observed_text,
            "similarity": round(similarity, 4),
            "expected": self.expected_gamertag,
            "confidence": round(confidence, 4),
            "timestamp": timestamp,
        }
        self.gamertag_mismatch_details = details
        path = self.proofs.save_once(
            f"mismatch_{self.slot}",
            frame,
            f"gamertag_mismatch_{self.slot}",
            timestamp=timestamp,
            roi=None,
        )
        self.gamertag_mismatch_proof = path
        event_details = {key: value for key, value in details.items() if key != "timestamp"}
        new_events.append(self._event("gamertag_mismatch", timestamp, **event_details, proof=path))

    # ------------------------------------------------------------------
    # Frame processing
    # ------------------------------------------------------------------
    def process_frame(self, frame: np.ndarray, timestamp: float) -> dict[str, Any]:
        """Analyze one frame.  Returns a result dict with snapshot + new events."""
        if self.locked:
            return self._result(timestamp, new_events=[], new_end_signal=None, burst_next=False, integrity={})
        if frame is None or not isinstance(frame, np.ndarray) or frame.size == 0:
            return self._result(timestamp, new_events=[], new_end_signal=None, burst_next=False, integrity={})

        self.frame_index += 1
        if self.first_frame_at is None:
            self.first_frame_at = timestamp
        new_events: list[dict[str, Any]] = []

        # 1) Frame integrity: frozen frame hash + abrupt scene cuts.
        integrity, integrity_events = self._frame_integrity(frame, timestamp)
        new_events.extend(integrity_events)

        # 2) Gamertag regions (lobby / squad HUD / kill feed).
        for region in self.gamertag_regions:
            reading = read_text_region(
                frame,
                region,
                self.ocr_engine,
                confidence_gate=self.confidence_gate,
                default_preprocess=self.default_preprocess,
            )
            smoother = self.region_smoothers[region["name"]]
            if not reading:
                smoother.reset_candidate()
                continue
            text, confidence = reading
            if confidence + 1e-9 < self.confidence_gate:
                smoother.reset_candidate()
                continue
            similarity = gamertag_similarity(text, self.expected_gamertag)
            if similarity > self.gamertag_similarity_best:
                self.gamertag_similarity_best = similarity
            key = canonical_gamertag(text) or re.sub(r"\s+", " ", text.upper()).strip()
            if not smoother.update(key):
                continue
            if similarity >= GAMERTAG_MATCH_THRESHOLD:
                self._mark_gamertag_verified(
                    frame,
                    timestamp,
                    region["name"],
                    region["location"],
                    text,
                    similarity,
                    confidence,
                    new_events,
                )
            elif region["slot"]:
                self._mark_gamertag_mismatch(
                    frame,
                    timestamp,
                    region["name"],
                    region["location"],
                    text,
                    similarity,
                    confidence,
                    new_events,
                )

        # 3) Static HUD counters.
        counter_updates: list[dict[str, Any]] = []
        for metric, reader in self.counters.items():
            update = reader.read(frame, timestamp)
            if update is not None:
                self.verified_metrics[metric] = update.value
                self.metric_confidences[metric] = update.confidence
                if update.changed:
                    counter_updates.append(update.to_dict())
                    new_events.append(
                        self._event(
                            "counter_updated",
                            timestamp,
                            metric=metric,
                            value=update.value,
                            previous=update.previous,
                            confidence=round(update.confidence, 4),
                        )
                    )

        # 4) Pre-match HUD visibility check.
        for metric in self.hud_required:
            counter = self.counters.get(metric)
            if counter is None:
                continue
            attempt = counter.last_attempt
            if (
                attempt.get("parsed")
                and attempt.get("timestamp") == timestamp
                and float(attempt.get("confidence", 0.0)) + 1e-9 >= self.confidence_gate
            ):
                self.hud_readable.add(metric)
        elapsed = (timestamp - (self.first_frame_at or timestamp)) >= self.pre_match_window_seconds - 1e-9
        self.hud_window_elapsed = elapsed or len(self.hud_readable) == len(self.hud_required)
        if not self.hud_required:
            self.hud_complete = True
            self.hud_blocked = False
        elif len(self.hud_readable) == len(self.hud_required):
            self.hud_complete = True
            if self.hud_blocked:
                self.hud_blocked = False
                new_events.append(
                    self._event("hud_recovered", timestamp, readable_metrics=sorted(self.hud_readable))
                )
            if not self.hud_window_elapsed:
                self.hud_window_elapsed = True
        elif elapsed:
            self.hud_complete = False
            self.hud_blocked = True
            if not self.hud_blocked_logged:
                self.hud_blocked_logged = True
                warning = self._hud_snapshot()["warning"]
                path = self.proofs.save_once(
                    f"hud_blocked_{self.slot}", frame, f"hud_blocked_{self.slot}", timestamp=timestamp, roi=None
                )
                event = self._event(
                    "hud_blocked",
                    timestamp,
                    message=(warning or {}).get("message"),
                    unreadable_metrics=(warning or {}).get("unreadable_metrics", []),
                    proof=path,
                )
                self.events.append(event)
                new_events.append(event)
        else:
            self.hud_complete = False
            self.hud_blocked = False

        # 5) Active contract box OCR (cross-reference for typed matches) + banners.
        for name, tracker in self.banners.items():
            box_cfg = tracker.config.get("active_contract_box")
            if self.contract_type and box_cfg:
                box_reading = read_active_contract_box(
                    frame,
                    ROI.from_dict(box_cfg),
                    self.ocr_engine,
                    confidence_gate=self.confidence_gate,
                    preprocess=merge_preprocess(self.default_preprocess, tracker.config.get("preprocess")),
                )
                if box_reading:
                    self.last_active_contract[name] = {**box_reading, "timestamp": timestamp}

            read = tracker.read(frame, timestamp)
            self.last_banner_reads[name] = {
                "raw_text": read.raw_text,
                "normalized_text": read.normalized_text,
                "confidence": round(read.confidence, 4),
                "matched_complete": read.matched_complete,
                "ignored": read.ignored,
                "event": read.event,
                "reason": read.reason,
                "timestamp": timestamp,
            }
            if not read.event:
                continue

            # Re-validate the active contract type right before counting.
            active_text: str | None = None
            active_conf = 1.0
            accepted = True
            reject_reason: str | None = None
            if self.contract_type:
                last_box = self.last_active_contract.get(name)
                max_age = float(tracker.config.get("active_contract_max_age_seconds", 10.0))
                if not box_cfg:
                    accepted = False
                    reject_reason = "active_contract_box_missing_in_game_config"
                elif not last_box:
                    accepted = False
                    reject_reason = "active_contract_box_unreadable"
                elif timestamp - float(last_box["timestamp"]) > max_age:
                    accepted = False
                    reject_reason = "active_contract_box_stale"
                elif not contract_type_matches(str(last_box["text"]), self.contract_type, tracker.config):
                    accepted = False
                    reject_reason = "contract_type_mismatch"
                else:
                    active_text = str(last_box["text"])
                    active_conf = float(last_box.get("confidence", 0.0))

            if not accepted:
                event = self._event(
                    "banner_rejected",
                    timestamp,
                    banner=name,
                    metric=tracker.metric,
                    raw_text=read.raw_text,
                    confidence=round(read.confidence, 4),
                    reason=reject_reason,
                    expected_contract_type=self.contract_type,
                    active_contract_text=active_text,
                )
                self.events.append(event)
                new_events.append(event)
                continue

            tracker.mark_counted(
                timestamp,
                raw_text=read.raw_text,
                confidence=read.confidence,
                contract_type=self.contract_type,
                active_contract_text=active_text,
            )
            metric = tracker.metric
            value: int | None = None
            if metric:
                count = self.event_counts.get(metric, 0) + 1
                self.event_counts[metric] = count
                self.verified_metrics[metric] = count
                self.metric_confidences[metric] = min(read.confidence, active_conf)
                value = count
            proof_path = self.proofs.save_once(
                f"banner_{name}_{self.slot}",
                frame,
                f"banner_{metric or name}_{self.slot}",
                timestamp=timestamp,
                roi=None,
            )
            event = self._event(
                "banner_counted",
                timestamp,
                banner=name,
                metric=metric,
                value=value,
                raw_text=read.raw_text,
                confidence=round(read.confidence, 4),
                contract_type=self.contract_type,
                active_contract_text=active_text,
                proof=proof_path,
            )
            self.events.append(event)
            new_events.append(event)

        # 6) Row-based scoreboard / box score.
        try:
            scoreboard_reading = self.scoreboard.read(frame, self.expected_gamertag, timestamp)
        except Exception:
            self.ocr_errors += 1
            scoreboard_reading = None
        if scoreboard_reading is not None:
            self.last_scoreboard_reading = scoreboard_reading.to_dict()
            if (
                scoreboard_reading.similarity >= GAMERTAG_MATCH_THRESHOLD
                and not self.gamertag_verified
            ):
                self._mark_gamertag_verified(
                    frame,
                    timestamp,
                    "scoreboard",
                    "scoreboard",
                    scoreboard_reading.name_text,
                    scoreboard_reading.similarity,
                    scoreboard_reading.confidence,
                    new_events,
                    proof_roi=self.scoreboard.roi,
                )
            for metric, value in scoreboard_reading.metrics.items():
                self.verified_metrics[metric] = value
                self.metric_confidences[metric] = scoreboard_reading.confidence
            event = self._event(
                "scoreboard_stable",
                timestamp,
                metrics=scoreboard_reading.metrics,
                confidence=round(scoreboard_reading.confidence, 4),
                similarity=round(scoreboard_reading.similarity, 4),
                name_text=scoreboard_reading.name_text,
                is_final=scoreboard_reading.is_final,
            )
            self.events.append(event)
            new_events.append(event)
            if scoreboard_reading.is_final:
                self.match_end.lock_scoreboard(scoreboard_reading)
                proof_path = self.proofs.save_once(
                    f"final_scoreboard_{self.slot}",
                    frame,
                    f"final_scoreboard_{self.slot}",
                    timestamp=timestamp,
                    roi=self.scoreboard.roi,
                )
                event = self._event(
                    "final_scoreboard",
                    timestamp,
                    metrics=scoreboard_reading.metrics,
                    confidence=round(scoreboard_reading.confidence, 4),
                    proof=proof_path,
                )
                self.events.append(event)
                new_events.append(event)

        # 7) Match-end banners / final placement / scoreboard end signal.
        try:
            self.match_end.update(frame, timestamp)
        except Exception:
            self.ocr_errors += 1
        locked_signal = self.match_end.locked_signal
        new_end_signal: dict[str, Any] | None = None
        if locked_signal is not None:
            key = (
                locked_signal.get("reason"),
                locked_signal.get("result"),
                locked_signal.get("final_placement"),
                locked_signal.get("raw_text"),
                locked_signal.get("timestamp"),
            )
            if key != self._reported_end_key:
                self._reported_end_key = key
                self.end_signal = dict(locked_signal)
                new_end_signal = self.end_signal
                if locked_signal.get("reason") == "banner":
                    path = self.proofs.save_once(
                        f"final_screen_{self.slot}",
                        frame,
                        f"final_{self.slot}",
                        timestamp=timestamp,
                        roi=None,
                    )
                elif locked_signal.get("reason") == "final_scoreboard":
                    path = self.proofs.get_once_path(f"final_scoreboard_{self.slot}")
                else:
                    path = self.proofs.save_once(
                        f"final_screen_{self.slot}",
                        frame,
                        f"final_{self.slot}",
                        timestamp=timestamp,
                        roi=None,
                    )
                event = self._event(
                    "end_signal",
                    timestamp,
                    result=locked_signal.get("result"),
                    reason=locked_signal.get("reason"),
                    confidence=round(float(locked_signal.get("confidence", 0.0)), 4),
                    raw_text=locked_signal.get("raw_text"),
                    region=locked_signal.get("region"),
                    final_placement=locked_signal.get("final_placement"),
                    proof=path,
                )
                self.events.append(event)
                new_events.append(event)

        # Fast-burst sampling while a completion banner is being confirmed.
        burst_next = False
        for tracker in self.banners.values():
            last = tracker.last_read
            if last.matched_complete and not last.event and last.reason == "confirming":
                burst_next = True
                break
        for banner_cfg in self.match_end.banners:
            smoother = self.match_end.banner_smoothers.get(banner_cfg["name"])
            if smoother is not None and 0 < smoother.streak < smoother.required_frames:
                burst_next = True
                break

        return self._result(
            timestamp,
            new_events=new_events,
            new_end_signal=new_end_signal,
            burst_next=burst_next,
            integrity=integrity,
            counter_updates=counter_updates,
        )

    def _result(
        self,
        timestamp: float,
        *,
        new_events: list[dict[str, Any]],
        new_end_signal: dict[str, Any] | None,
        burst_next: bool,
        integrity: dict[str, Any],
        counter_updates: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return {
            "slot": self.slot,
            "timestamp": timestamp,
            "frame_index": self.frame_index,
            "new_events": new_events,
            "new_end_signal": new_end_signal,
            "burst_next": burst_next,
            "counter_updates": counter_updates or [],
            "integrity": integrity,
            "snapshot": self.snapshot(),
        }

    def snapshot(self) -> dict[str, Any]:
        return {
            "slot": self.slot,
            "expected_gamertag": self.expected_gamertag,
            "locked": self.locked,
            "frame_index": self.frame_index,
            "first_frame_at": self.first_frame_at,
            "verified_metrics": dict(self.verified_metrics),
            "metric_confidences": dict(self.metric_confidences),
            "event_counts": dict(self.event_counts),
            "gamertag": self._gamertag_snapshot(),
            "hud": self._hud_snapshot(),
            "banners": {name: tracker.snapshot() for name, tracker in self.banners.items()},
            "last_banner_reads": dict(self.last_banner_reads),
            "scoreboard": self.scoreboard.snapshot(),
            "counters": {metric: reader.snapshot() for metric, reader in self.counters.items()},
            "counter_rejections": {
                metric: reader.rejections[-10:] for metric, reader in self.counters.items() if reader.rejections
            },
            "integrity": {
                "frozen": self.frozen,
                "scene_cuts_count": len(self.scene_cuts),
                "scene_cuts": self.scene_cuts[-10:],
                "ocr_errors": self.ocr_errors,
            },
            "end_signal": self.end_signal,
            "match_end": self.match_end.snapshot(),
            "events": list(self.events)[-25:],
        }


# ---------------------------------------------------------------------------
# RefereeWorker: coordinates two player streams + rules engine for one match
# ---------------------------------------------------------------------------
class RefereeWorker:
    """Async worker that monitors both streams and records the AI verdict."""

    def __init__(
        self,
        job: WagerJob,
        settings: Settings,
        game_cfg: dict[str, Any],
        ocr_engine: Any,
        proofs: ProofRecorder,
        *,
        resolver: Any | None = None,
        frame_source_factory: Callable[[str, str], Any] | None = None,
        audio_probe: Any | None = None,
        on_update: Callable[[dict[str, Any]], Any] | None = None,
        on_final: Callable[[dict[str, Any]], Any] | None = None,
    ) -> None:
        self.job = job
        self.settings = settings
        self.game_cfg = game_cfg
        self.ocr_engine = ocr_engine
        self.proofs = proofs
        self.resolver = resolver or StreamlinkResolver(settings.stream_quality)
        self.frame_source_factory = frame_source_factory or (
            lambda url, slot: OpenCVFrameSource(url, name=f"{job.match_id}:{slot}")
        )
        if audio_probe is not None:
            self.audio_probe = audio_probe
        elif settings.audio_probe_enabled:
            self.audio_probe = FFmpegAudioProbe(
                binary=settings.ffmpeg_binary, silence_db=settings.audio_silence_db
            )
        else:
            self.audio_probe = None
        self.on_update = on_update
        self.on_final = on_final

        self.engine = RulesEngine(job.wager_config)
        self.analyzers: dict[str, PlayerAnalyzer] = {}
        for slot in SLOTS:
            pjob = job.player(slot)
            self.analyzers[slot] = PlayerAnalyzer(
                slot,
                job.game,
                game_cfg,
                job.wager_config,
                pjob.gamertag,
                ocr_engine,
                settings,
                proofs,
                contract_type=self.engine.contract_type,
                pre_match_window_seconds=job.pre_match_window_seconds,
            )
        self.scoreboard_enabled = bool(self.analyzers["player1"].scoreboard.enabled)

        self.phase = "starting"
        self.ai_result: dict[str, Any] | None = None
        self.error: str | None = None
        self.last_eval: RuleEvaluation | None = None
        self.progress = 0.0
        self.events_log: deque[dict[str, Any]] = deque(maxlen=250)

        self.player_state: dict[str, dict[str, Any]] = {}
        for slot in SLOTS:
            self.player_state[slot] = {
                "metrics": {},
                "metric_confidences": {},
                "gamertag": {
                    "verified": False,
                    "mismatch": False,
                    "best_similarity": 0.0,
                    "verified_at": None,
                    "verified_region": None,
                    "mismatch_details": None,
                },
                "hud": dict(self.analyzers[slot]._hud_snapshot()),
                "integrity": {"frozen": False, "scene_cuts_count": 0, "scene_cuts": []},
                "stream": {
                    "resolved": False,
                    "live": False,
                    "offline": False,
                    "offline_reason": None,
                    "hls_url": None,
                    "title": None,
                    "viewer_count": None,
                    "source": None,
                    "audio": None,
                    "audio_silent": False,
                    "audio_probe_unavailable": False,
                },
                "end_signal": None,
                "banner_states": {},
                "scoreboard": None,
                "counters": {},
                "snapshot": {},
            }

        self.banner_results: dict[str, str | None] = {"player1": None, "player2": None}
        self.banner_confidences: dict[str, float] = {}
        self.any_end = False
        self.end_reason: str | None = None
        self.end_signal_timestamp: float | None = None
        self.final_grace_started: float | None = None
        self.final_grace_reason: str | None = None
        self.forced_end_reason: str | None = None
        self.sticky_stream_issues: set[str] = set()
        self.audio_silent_streaks: dict[str, int] = {"player1": 0, "player2": 0}
        self.burst_next: dict[str, bool] = {"player1": False, "player2": False}
        self.offline_since: dict[str, float | None] = {"player1": None, "player2": None}
        self.offline_ever: dict[str, bool] = {"player1": False, "player2": False}

        self._stop_event: asyncio.Event | None = None
        self._child_tasks: set[asyncio.Task[Any]] = set()
        self._stream_tasks: list[asyncio.Task[Any]] = []
        self._audio_tasks: dict[str, asyncio.Task[Any]] = {}
        self._latest_frames: dict[str, Any] = {}
        self._last_analysis_ts: float | None = None
        self._last_match_ended: bool = False
        self._last_snapshot: dict[str, Any] | None = None
        self._completed = False
        self._finalized_payload: dict[str, Any] | None = None

    # ------------------------------------------------------------------
    # Async callback + timing helpers
    # ------------------------------------------------------------------
    async def _emit(self, callback: Callable[[dict[str, Any]], Any] | None, payload: dict[str, Any]) -> None:
        if callback is None:
            return
        try:
            result = callback(payload)
            if inspect.isawaitable(result):
                await result
        except Exception:
            logger.exception("Callback failed for match %s", self.job.match_id)

    async def _sleep_or_stop(self, seconds: float) -> bool:
        """Sleep up to seconds; returns True if stop was requested."""
        if self._stop_event is None:
            await asyncio.sleep(seconds)
            return False
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=max(0.0, seconds))
            return True
        except asyncio.TimeoutError:
            return False

    def _sample_interval(self, slot: str) -> float:
        if self.burst_next.get(slot):
            return self.settings.fast_sample_interval_seconds
        if (
            self.final_grace_started is not None
            or self.any_end
            or self.forced_end_reason is not None
            or self.progress + 1e-9 >= self.settings.fast_progress_threshold
        ):
            return self.settings.fast_sample_interval_seconds
        return self.settings.sample_interval_seconds

    # ------------------------------------------------------------------
    # Stream + audio loops
    # ------------------------------------------------------------------
    async def _stream_loop(self, slot: str, queue: asyncio.Queue[dict[str, Any]]) -> None:
        assert self._stop_event is not None
        settings = self.settings
        job_player = self.job.player(slot)
        source: Any | None = None
        known_offline = False
        stream_live = False
        hls_url: str | None = None
        last_seq = -1
        last_new_frame_mono: float | None = None
        next_sample_due = 0.0
        audio_started = False
        next_resolve_at = 0.0
        info: StreamInfo | None = None
        poll_sleep = max(0.005, min(0.05, settings.fast_sample_interval_seconds / 5.0))

        try:
            while not self._stop_event.is_set():
                now_mono = asyncio.get_running_loop().time()
                if not stream_live:
                    if now_mono >= next_resolve_at:
                        try:
                            info = await asyncio.to_thread(self.resolver.resolve, job_player.stream_url)
                        except Exception as exc:
                            info = StreamInfo(live=False, error=f"Resolver error: {exc}")
                        if info.live and info.hls_url:
                            stream_live = True
                            hls_url = info.hls_url
                            known_offline = False
                            last_new_frame_mono = None
                            next_sample_due = 0.0
                            last_seq = -1
                            await queue.put(
                                {
                                    "type": "stream_live",
                                    "slot": slot,
                                    "info": info.to_dict(),
                                    "timestamp": time.time(),
                                }
                            )
                            try:
                                source = self.frame_source_factory(hls_url, slot)
                                source.start()
                            except Exception as exc:
                                await queue.put(
                                    {
                                        "type": "offline",
                                        "slot": slot,
                                        "reason": f"Capture start failed: {exc}",
                                        "timestamp": time.time(),
                                        "source": "capture",
                                    }
                                )
                                source = None
                                stream_live = False
                                next_resolve_at = asyncio.get_running_loop().time() + settings.offline_retry_seconds
                                continue
                            if self.audio_probe is not None and not audio_started:
                                audio_started = True
                                task = asyncio.create_task(self._audio_loop(slot, hls_url, queue))
                                self._audio_tasks[slot] = task
                                self._child_tasks.add(task)
                                task.add_done_callback(self._child_tasks.discard)
                        else:
                            if not known_offline:
                                known_offline = True
                                await queue.put(
                                    {
                                        "type": "offline",
                                        "slot": slot,
                                        "reason": info.error or "Stream is offline.",
                                        "timestamp": time.time(),
                                        "source": "resolver",
                                    }
                                )
                            await self._sleep_or_stop(settings.offline_retry_seconds)
                            next_resolve_at = asyncio.get_running_loop().time()
                            continue

                if stream_live and source is not None:
                    latest = None
                    try:
                        latest = source.latest()
                    except Exception:
                        latest = None
                    if latest is not None:
                        frame, frame_ts, seq = latest
                        if seq != last_seq:
                            last_seq = seq
                            self._latest_frames[slot] = frame
                            last_new_frame_mono = asyncio.get_running_loop().time()
                            if known_offline:
                                known_offline = False
                                await queue.put(
                                    {
                                        "type": "stream_live",
                                        "slot": slot,
                                        "info": (info.to_dict() if info else {"live": True}),
                                        "timestamp": time.time(),
                                    }
                                )
                        now_mono = asyncio.get_running_loop().time()
                        if seq != -1 and now_mono >= next_sample_due:
                            analysis = await asyncio.to_thread(
                                self.analyzers[slot].process_frame,
                                frame,
                                frame_ts if frame_ts else time.time(),
                            )
                            await queue.put(
                                {
                                    "type": "analysis",
                                    "slot": slot,
                                    "analysis": analysis,
                                    "timestamp": analysis.get("timestamp", time.time()),
                                }
                            )
                            if analysis.get("burst_next"):
                                next_interval = self.settings.fast_sample_interval_seconds
                            else:
                                next_interval = self._sample_interval(slot)
                            next_sample_due = asyncio.get_running_loop().time() + next_interval
                    else:
                        now_mono = asyncio.get_running_loop().time()
                        started_waiting = last_new_frame_mono or now_mono
                        if (
                            not known_offline
                            and now_mono - started_waiting >= settings.frame_timeout_seconds
                        ):
                            known_offline = True
                            await queue.put(
                                {
                                    "type": "offline",
                                    "slot": slot,
                                    "reason": "No video frames received from stream.",
                                    "timestamp": time.time(),
                                    "source": "capture",
                                }
                            )
                    source_offline = bool(getattr(source, "offline", False))
                    if source_offline and not known_offline:
                        known_offline = True
                        await queue.put(
                            {
                                "type": "offline",
                                "slot": slot,
                                "reason": getattr(source, "error", None) or "Stream capture offline.",
                                "timestamp": time.time(),
                                "source": "capture",
                            }
                        )
                    elif (
                        not source_offline
                        and known_offline
                        and getattr(source, "connected", True)
                    ):
                        known_offline = False
                        await queue.put(
                            {
                                "type": "stream_live",
                                "slot": slot,
                                "info": (info.to_dict() if info else {"live": True}),
                                "timestamp": time.time(),
                            }
                        )
                    await self._sleep_or_stop(poll_sleep)
                else:
                    await self._sleep_or_stop(poll_sleep)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # pragma: no cover - defensive
            logger.exception("Stream loop error for %s %s", self.job.match_id, slot)
            try:
                await queue.put(
                    {
                        "type": "stream_error",
                        "slot": slot,
                        "error": str(exc),
                        "timestamp": time.time(),
                    }
                )
            except Exception:
                pass
        finally:
            if source is not None:
                try:
                    source.stop()
                except Exception:
                    pass

    async def _audio_loop(self, slot: str, hls_url: str, queue: asyncio.Queue[dict[str, Any]]) -> None:
        assert self._stop_event is not None
        assert self.audio_probe is not None
        while not self._stop_event.is_set():
            try:
                probe_method = getattr(self.audio_probe, "probe_sync", None) or getattr(
                    self.audio_probe, "probe"
                )
                result = await asyncio.to_thread(
                    probe_method,
                    hls_url,
                    self.settings.audio_probe_duration_seconds,
                    self.settings.audio_probe_timeout_seconds,
                )
                result_dict = result.to_dict() if hasattr(result, "to_dict") else dict(result)
            except Exception as exc:
                result_dict = AudioProbeResult(
                    available=False, error=f"Audio probe error: {exc}", probed_at=time.time()
                ).to_dict()
            await queue.put(
                {
                    "type": "audio",
                    "slot": slot,
                    "result": result_dict,
                    "timestamp": time.time(),
                }
            )
            if await self._sleep_or_stop(self.settings.audio_probe_interval_seconds):
                return

    # ------------------------------------------------------------------
    # State updates
    # ------------------------------------------------------------------
    def _log_event(self, event_type: str, slot: str | None, timestamp: float, **payload: Any) -> None:
        self.events_log.append(
            {"type": event_type, "slot": slot, "timestamp": timestamp, **payload}
        )

    def _apply_analysis(self, slot: str, analysis: dict[str, Any]) -> None:
        snapshot = analysis.get("snapshot") or {}
        state = self.player_state[slot]
        state["snapshot"] = snapshot
        state["metrics"] = dict(analysis.get("metrics") or snapshot.get("verified_metrics") or {})
        state["metric_confidences"] = dict(
            analysis.get("metric_confidences") or snapshot.get("metric_confidences") or {}
        )
        state["gamertag"] = dict(snapshot.get("gamertag") or state["gamertag"])
        state["hud"] = dict(snapshot.get("hud") or state["hud"])
        state["integrity"] = dict(snapshot.get("integrity") or state["integrity"])
        state["banners"] = snapshot.get("banners") or {}
        state["scoreboard"] = snapshot.get("scoreboard")
        state["counters"] = snapshot.get("counters") or {}
        state["banner_states"] = snapshot.get("banners") or {}
        timestamp = float(analysis.get("timestamp") or time.time())
        self._last_analysis_ts = timestamp
        self.burst_next[slot] = bool(analysis.get("burst_next"))

        integrity = analysis.get("integrity") or {}
        if integrity.get("frozen_triggered"):
            self.sticky_stream_issues.add(f"frozen_stream:{slot}")

        for event in analysis.get("new_events") or []:
            self.events_log.append(event)

        new_end_signal = analysis.get("new_end_signal")
        if new_end_signal:
            state["end_signal"] = new_end_signal
            self.any_end = True
            if self.end_reason is None:
                self.end_reason = new_end_signal.get("reason")
            self.end_signal_timestamp = timestamp
            result = new_end_signal.get("result")
            reason = new_end_signal.get("reason")
            if result in {"victory", "defeat"}:
                self.banner_results[slot] = result
                self.banner_confidences[slot] = float(new_end_signal.get("confidence", 0.0))
                if self.end_reason in {"final_scoreboard", "final_placement"}:
                    self.end_reason = "banner"
                self._log_event(
                    "banner_end_signal",
                    slot,
                    timestamp,
                    result=result,
                    confidence=float(new_end_signal.get("confidence", 0.0)),
                    raw_text=new_end_signal.get("raw_text"),
                )
            elif reason == "final_scoreboard" and self.end_reason is None:
                self.end_reason = "final_scoreboard"
            elif reason == "final_placement" and self.end_reason is None:
                self.end_reason = "final_placement"

    def _apply_offline(self, slot: str, reason: str, timestamp: float) -> None:
        state = self.player_state[slot]["stream"]
        state["offline"] = True
        state["live"] = False
        state["offline_reason"] = reason
        state["resolved"] = True
        loop_time = asyncio.get_running_loop().time()
        if self.offline_since.get(slot) is None:
            self.offline_since[slot] = loop_time
        new_issue = f"stream_offline:{slot}"
        if new_issue not in self.sticky_stream_issues:
            self._log_event("stream_offline", slot, timestamp, reason=reason)
        self.sticky_stream_issues.add(new_issue)
        self.offline_ever[slot] = True

    def _apply_stream_live(self, slot: str, info: dict[str, Any], timestamp: float) -> None:
        stream = self.player_state[slot]["stream"]
        was_offline = bool(stream.get("offline"))
        stream["resolved"] = True
        stream["live"] = bool(info.get("live", True))
        stream["offline"] = not bool(info.get("live", True))
        stream["offline_reason"] = info.get("error")
        stream["hls_url"] = info.get("hls_url")
        stream["title"] = info.get("title")
        stream["viewer_count"] = info.get("viewer_count")
        stream["source"] = info.get("source")
        self.offline_since[slot] = None
        if was_offline or info.get("live"):
            self._log_event(
                "stream_live",
                slot,
                timestamp,
                channel=info.get("channel"),
                source=info.get("source"),
                title=info.get("title"),
            )

    def _apply_audio(self, slot: str, result: dict[str, Any], timestamp: float) -> None:
        stream = self.player_state[slot]["stream"]
        stream["audio"] = result
        if not result.get("available"):
            stream["audio_probe_unavailable"] = True
            self._log_event(
                "audio_probe_unavailable",
                slot,
                timestamp,
                error=result.get("error"),
            )
            return
        if result.get("silent"):
            self.audio_silent_streaks[slot] = self.audio_silent_streaks.get(slot, 0) + 1
            if self.audio_silent_streaks[slot] >= self.settings.audio_silent_confirmations:
                stream["audio_silent"] = True
                issue = f"audio_silent:{slot}"
                if issue not in self.sticky_stream_issues:
                    self._log_event(
                        "audio_silent",
                        slot,
                        timestamp,
                        mean_db=result.get("mean_db"),
                        max_db=result.get("max_db"),
                        threshold_db=self.settings.audio_silence_db,
                    )
                self.sticky_stream_issues.add(issue)
        else:
            self.audio_silent_streaks[slot] = 0
            self._log_event(
                "audio_active",
                slot,
                timestamp,
                mean_db=result.get("mean_db"),
                max_db=result.get("max_db"),
            )

    # ------------------------------------------------------------------
    # Snapshot / status / evaluation
    # ------------------------------------------------------------------
    def _live_status(self) -> str:
        offline_slots = [slot for slot in SLOTS if self.player_state[slot]["stream"].get("offline")]
        if offline_slots:
            return "stream_offline"
        if any(self.player_state[slot]["hud"].get("blocked") for slot in SLOTS):
            return "hud_blocked"
        if any(
            self.player_state[slot]["hud"].get("required_metrics")
            and not self.player_state[slot]["hud"].get("complete")
            for slot in SLOTS
        ):
            return "pre_match_check"
        if self.final_grace_started is not None:
            return "finalizing"
        return "monitoring"

    def _metric_confidences_for_engine(self) -> dict[str, float]:
        result: dict[str, float] = {}
        for slot in SLOTS:
            state = self.player_state[slot]
            metrics = state["metrics"]
            confs = state["metric_confidences"]
            used = [
                float(confs.get(metric, 0.0))
                for metric in self.engine.required_metrics
                if metric in metrics
            ]
            result[slot] = min(used) if used else 0.0
        return result

    def _integrity_snapshot(self) -> dict[str, Any]:
        stream_issues: set[str] = set(self.sticky_stream_issues)
        gamertags_verified = True
        gamertag_mismatch = False
        unverified: list[str] = []
        warnings: list[str] = []
        for slot in SLOTS:
            state = self.player_state[slot]
            gt = state["gamertag"]
            if not gt.get("verified"):
                gamertags_verified = False
                unverified.append(slot)
            if gt.get("mismatch"):
                gamertag_mismatch = True
            if state["stream"].get("offline"):
                stream_issues.add(f"stream_offline:{slot}")
            if state["integrity"].get("frozen"):
                stream_issues.add(f"frozen_stream:{slot}")
            if state["hud"].get("blocked"):
                stream_issues.add(f"hud_blocked:{slot}")
            if state["stream"].get("audio_probe_unavailable"):
                warnings.append(f"audio_probe_unavailable:{slot}")
        blocking = sorted(stream_issues)
        final_eval = self.last_eval
        high_confidence_ready = bool(
            final_eval is not None
            and final_eval.final
            and final_eval.winner_slot in SLOTS
            and float(final_eval.confidence) + 1e-9 >= 0.90
            and gamertags_verified
            and not gamertag_mismatch
            and not blocking
        )
        return {
            "gamertags_verified": gamertags_verified,
            "gamertag_mismatch": gamertag_mismatch,
            "gamertags_unverified": unverified,
            "stream_issues": blocking,
            "blocking_issues": blocking,
            "warnings": sorted(warnings),
            "can_ai_break_tie": high_confidence_ready,
        }

    def _build_snapshot(
        self,
        *,
        status: str | None = None,
        evaluation: RuleEvaluation | None = None,
    ) -> dict[str, Any]:
        evaluation = evaluation if evaluation is not None else self.last_eval
        current_status = status or self.phase
        players_payload: dict[str, Any] = {}
        for slot in SLOTS:
            state = self.player_state[slot]
            pjob = self.job.player(slot)
            players_payload[slot] = {
                "slot": slot,
                "id": pjob.player_id,
                "gamertag": pjob.gamertag,
                "stream_url": pjob.stream_url,
                "gamertag_verified": bool(state["gamertag"].get("verified")),
                "gamertag_mismatch": bool(state["gamertag"].get("mismatch")),
                "gamertag_similarity": float(state["gamertag"].get("best_similarity", 0.0)),
                "gamertag_details": state["gamertag"],
                "verified_metrics": dict(state["metrics"]),
                "metric_confidences": {
                    key: round(float(value), 4) for key, value in state["metric_confidences"].items()
                },
                "hud_blocked": bool(state["hud"].get("blocked")),
                "hud": state["hud"],
                "stream": {
                    **{
                        key: value
                        for key, value in state["stream"].items()
                        if key not in {"hls_url"}
                    },
                },
                "integrity": state["integrity"],
                "banners": state.get("banner_states", {}),
                "scoreboard": state.get("scoreboard"),
                "counters": state.get("counters", {}),
                "end_signal": state.get("end_signal"),
                "last_events": (state.get("snapshot") or {}).get("events", [])[-10:],
            }

        integrity = self._integrity_snapshot()
        eval_dict = evaluation.to_dict() if evaluation is not None else None
        ai_result = dict(self.ai_result) if self.ai_result else None
        proof_paths = self.proofs.proof_paths()
        now_iso = iso_time(time.time())

        wager_payload = {
            "type": self.engine.wager_type,
            "config": self.job.wager_config,
            "scores": evaluation.scores if evaluation is not None else {},
            "progress_fraction": round(float(evaluation.progress_fraction), 4) if evaluation else 0.0,
            "leader": evaluation.winner_slot if evaluation is not None else None,
            "reason": evaluation.reason if evaluation is not None else "starting",
            "final": bool(evaluation.final) if evaluation is not None else False,
            "verified_at": iso_time(evaluation.verified_at) if evaluation is not None else None,
            "first_reached_at": {
                slot: iso_time(value) for slot, value in (evaluation.first_reached_at.items() if evaluation else [])
            },
            "tie_breakers_applied": list(evaluation.tie_breakers_applied) if evaluation else [],
            "details": evaluation.details if evaluation is not None else {},
            "events": list(self.events_log)[-30:],
        }
        spectator = {
            "match_id": self.job.match_id,
            "game": self.job.game,
            "game_display_name": self.job.display_name,
            "status": current_status,
            "wager_type": self.engine.wager_type,
            "players": {
                "player1": {
                    "label": "Player 1",
                    "metrics": dict(self.player_state["player1"]["metrics"]),
                },
                "player2": {
                    "label": "Player 2",
                    "metrics": dict(self.player_state["player2"]["metrics"]),
                },
            },
            "scores": evaluation.scores if evaluation is not None else {},
            "progress_fraction": round(float(evaluation.progress_fraction), 4) if evaluation else 0.0,
            "leader": evaluation.winner_slot if evaluation is not None else None,
            "final": bool(evaluation.final) if evaluation is not None else False,
            "winner_slot": ai_result.get("winner_slot") if ai_result else None,
            "ai_confidence": ai_result.get("confidence") if ai_result else None,
            "reason": ai_result.get("reason") if ai_result else (
                evaluation.reason if evaluation is not None else "starting"
            ),
            "updated_at": now_iso,
        }
        snapshot = {
            "match_id": self.job.match_id,
            "game": self.job.game,
            "display_name": self.job.display_name,
            "status": current_status,
            "player_ids": {"player1": self.job.player1.player_id, "player2": self.job.player2.player_id},
            "player1_id": self.job.player1.player_id,
            "player2_id": self.job.player2.player_id,
            "players": players_payload,
            "wager": wager_payload,
            "evaluation": eval_dict,
            "ai_result": ai_result,
            "integrity": integrity,
            "proof_screenshot_paths": proof_paths,
            "proof_folder": str(self.proofs.folder),
            "disputed_locked": self.proofs.is_disputed_locked(),
            "spectator": spectator,
            "events": list(self.events_log)[-50:],
            "error": self.error,
            "updated_at": now_iso,
            "created_at": iso_time(self.job.created_at),
        }
        return snapshot

    async def _emit_update(self, *, evaluation: RuleEvaluation | None = None) -> None:
        snapshot = self._build_snapshot(evaluation=evaluation)
        self._last_snapshot = snapshot
        await self._emit(self.on_update, snapshot)

    async def _recompute(
        self,
        queue: asyncio.Queue[dict[str, Any]],
        now_mono: float,
        *,
        force_end_reason: str | None = None,
    ) -> bool:
        """Evaluate rules, emit live state, and finalize when ready. Returns True if finalized."""
        if force_end_reason and self.forced_end_reason is None:
            self.forced_end_reason = force_end_reason
            self._log_event("forced_match_end", None, time.time(), reason=force_end_reason)

        metrics_by_slot = {slot: dict(self.player_state[slot]["metrics"]) for slot in SLOTS}
        confidences = self._metric_confidences_for_engine()
        match_ended = bool(self.any_end or self.forced_end_reason)
        self._last_match_ended = match_ended
        timestamp = self._last_analysis_ts or self.end_signal_timestamp or time.time()
        evaluation = self.engine.evaluate(
            metrics_by_slot,
            confidences,
            match_ended=match_ended,
            timestamp=timestamp,
            player_stream_results=self.banner_results,
            banner_confidences=self.banner_confidences,
            defer_lock=True,
        )
        self.last_eval = evaluation
        self.progress = float(evaluation.progress_fraction)

        if self.final_grace_started is not None:
            self.phase = "finalizing"
        else:
            self.phase = self._live_status()

        # Final grace window:
        #  * "evidence": winner is still unknown (scoreboard/banner evidence pending).
        #  * "settle": a winner is known from live counters, but the end-of-match
        #    scoreboards have not settled yet.  Waiting lets both final tables be read
        #    (updating final totals) and produces real final-scoreboard proof screenshots.
        can_grace = (
            evaluation.final
            and self.any_end
            and self.forced_end_reason is None
            and self.settings.final_grace_seconds > 0
        )
        needs_evidence = bool(
            can_grace
            and evaluation.winner_slot is None
            and evaluation.reason in GFACE_REASONS
            and (self.scoreboard_enabled or evaluation.reason == "missing_banner_confirmation")
        )
        needs_settle = bool(
            can_grace
            and evaluation.winner_slot is not None
            and self.scoreboard_enabled
            and not self._scoreboards_settled()
        )
        if self.final_grace_started is None and (needs_evidence or needs_settle):
            self.final_grace_started = now_mono
            self.final_grace_reason = "settle" if needs_settle else "evidence"
            self.phase = "finalizing"
            await self._emit_update(evaluation=evaluation)
            return False

        if self.final_grace_started is not None:
            grace_expired = (now_mono - self.final_grace_started) >= self.settings.final_grace_seconds - 1e-9
            if grace_expired:
                return await self._finalize(evaluation, force_match_ended=True)
            if evaluation.final:
                # Once a winner exists with scoreboard-enabled games, finish settling both
                # final tables inside the grace window before locking the verdict.
                if (
                    self.scoreboard_enabled
                    and evaluation.winner_slot is not None
                    and not self._scoreboards_settled()
                ):
                    await self._emit_update(evaluation=evaluation)
                    return False
                if evaluation.winner_slot is not None or not self._needs_grace(evaluation):
                    return await self._finalize(evaluation)
            await self._emit_update(evaluation=evaluation)
            return False

        if evaluation.final:
            return await self._finalize(evaluation)

        await self._emit_update(evaluation=evaluation)
        return False

    def _needs_grace(self, evaluation: RuleEvaluation) -> bool:
        return bool(
            evaluation.winner_slot is None
            and self.any_end
            and self.forced_end_reason is None
            and evaluation.reason in GFACE_REASONS
        )

    def _scoreboards_settled(self) -> bool:
        """True when every observed player's end-of-match scoreboard is latched.

        Games whose scoreboard is not a final signal (e.g. R6 mid-match K/A/D table)
        never settle early, so the grace window simply runs its full length.
        """
        if not self.scoreboard_enabled:
            return True
        observed = [slot for slot in SLOTS if self.player_state[slot]["snapshot"]]
        if not observed:
            return False
        for slot in observed:
            reader = self.analyzers[slot].scoreboard
            if not reader.final_signal or not reader.final_locked:
                return False
        return True

    async def _finalize(self, evaluation: RuleEvaluation, *, force_match_ended: bool = False) -> bool:
        """Commit the locked AI verdict, save final proof references, emit on_final."""
        if self._completed:
            return True
        metrics_by_slot = {slot: dict(self.player_state[slot]["metrics"]) for slot in SLOTS}
        confidences = self._metric_confidences_for_engine()
        match_ended = bool(self._last_match_ended or force_match_ended or self.any_end or self.forced_end_reason)
        timestamp = self._last_analysis_ts or time.time()
        final_eval = self.engine.evaluate(
            metrics_by_slot,
            confidences,
            match_ended=match_ended,
            timestamp=timestamp,
            player_stream_results=self.banner_results,
            banner_confidences=self.banner_confidences,
            defer_lock=False,
        )
        if not final_eval.final:  # safety: a committed verdict must be final
            self._last_match_ended = True
            final_eval = self.engine.evaluate(
                metrics_by_slot,
                confidences,
                match_ended=True,
                timestamp=timestamp,
                player_stream_results=self.banner_results,
                banner_confidences=self.banner_confidences,
                defer_lock=False,
            )
        self.last_eval = final_eval
        self.progress = float(final_eval.progress_fraction)

        for analyzer in self.analyzers.values():
            analyzer.lock_state()

        # Attach a final-snapshot proof for any player whose stream was observed but
        # whose analyzer did not reach a banner/scoreboard end screen (forced timeout,
        # offline stream, early grace expiry).  Frames stay in memory; only JPEG proofs
        # are written to disk.
        for slot in SLOTS:
            has_final_proof = bool(
                self.proofs.get_once_path(f"final_screen_{slot}")
                or self.proofs.get_once_path(f"final_scoreboard_{slot}")
            )
            frame = self._latest_frames.get(slot)
            if not has_final_proof and frame is not None:
                self.proofs.save_once(
                    f"final_snapshot_{slot}",
                    frame,
                    f"final_snapshot_{slot}",
                    timestamp=timestamp,
                )
        # Full frames are no longer needed once proofs are written; release them so
        # completed workers do not retain multi-megabyte images while records live on.
        self._latest_frames.clear()

        # Ensure end-of-match proofs are referenced even if no final screenshot exists.
        winner_slot = final_eval.winner_slot
        high_conf = bool(
            winner_slot
            and float(final_eval.confidence) + 1e-9 >= 0.90
        )
        ai_result = {
            "winner_slot": winner_slot,
            "winner_id": self.job.player_id(winner_slot),
            "confidence": round(float(final_eval.confidence), 4),
            "reason": final_eval.reason,
            "wager_type": final_eval.wager_type,
            "verified_at": iso_time(final_eval.verified_at),
            "first_reached_at": {
                slot: iso_time(value) for slot, value in final_eval.first_reached_at.items()
            },
            "scores": final_eval.scores,
            "tie_breakers_applied": list(final_eval.tie_breakers_applied),
            "progress_fraction": round(float(final_eval.progress_fraction), 4),
            "details": final_eval.details,
            "verdict_status": "verified" if high_conf and winner_slot else "inconclusive",
            "end_reason": self.end_reason if self.any_end else (self.forced_end_reason or "streams_ended"),
        }
        self.ai_result = ai_result
        self.phase = "finalizing"
        snapshot = self._build_snapshot(status="finalizing", evaluation=final_eval)
        self.phase = "ai_completed"
        snapshot["status"] = "ai_completed"
        snapshot["spectator"]["status"] = "ai_completed"
        snapshot["ai_result"] = ai_result
        snapshot["spectator"]["winner_slot"] = winner_slot
        snapshot["spectator"]["ai_confidence"] = ai_result["confidence"]
        snapshot["spectator"]["reason"] = final_eval.reason
        snapshot["spectator"]["final"] = True
        snapshot["spectator"]["leader"] = winner_slot
        snapshot["proof_screenshot_paths"] = self.proofs.proof_paths()
        snapshot["disputed_locked"] = self.proofs.is_disputed_locked()
        snapshot["integrity"] = self._integrity_snapshot()
        self._last_snapshot = snapshot
        self._completed = True

        payload = {
            "type": "ai_completed",
            "match_id": self.job.match_id,
            "game": self.job.game,
            "status": "ai_completed",
            "occurred_at": iso_time(time.time()),
            "ai_result": ai_result,
            "integrity": snapshot["integrity"],
            "players": snapshot["players"],
            "wager": snapshot["wager"],
            "evaluation": snapshot["evaluation"],
            "proof_screenshot_paths": snapshot["proof_screenshot_paths"],
            "proof_folder": snapshot["proof_folder"],
            "disputed_locked": snapshot["disputed_locked"],
            "spectator": snapshot["spectator"],
            "snapshot": snapshot,
        }
        self._finalized_payload = payload
        await self._emit(self.on_final, payload)
        return True

    async def _finalize_failure(self, message: str) -> None:
        if self._completed:
            return
        self.error = message
        self.phase = "failed"
        self._completed = True
        self._latest_frames.clear()
        snapshot = self._build_snapshot(status="failed")
        snapshot["error"] = message
        self._last_snapshot = snapshot
        payload = {
            "type": "failed",
            "match_id": self.job.match_id,
            "status": "failed",
            "error": message,
            "occurred_at": iso_time(time.time()),
            "snapshot": snapshot,
        }
        self._finalized_payload = payload
        await self._emit(self.on_final, payload)

    # ------------------------------------------------------------------
    # Main coordinator
    # ------------------------------------------------------------------
    async def run(self) -> dict[str, Any] | None:
        """Run the match until the AI verdict is recorded.  Returns the final payload."""
        loop = asyncio.get_running_loop()
        self._stop_event = asyncio.Event()
        tasks: list[asyncio.Task[Any]] = []
        try:
            # Fail fast if local OCR backend cannot start.
            ensure_ready = getattr(self.ocr_engine, "ensure_ready", None)
            if ensure_ready is not None:
                await asyncio.to_thread(ensure_ready)

            queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=500)
            self.phase = "starting"
            await self._emit_update()
            for slot in SLOTS:
                task = asyncio.create_task(self._stream_loop(slot, queue))
                self._stream_tasks.append(task)
                tasks.append(task)

            run_started = loop.time()
            last_emit_mono = run_started

            while not self._completed:
                now_mono = loop.time()
                timeout = 0.05 if self.settings.fast_sample_interval_seconds < 0.2 else 0.25
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=timeout)
                except asyncio.TimeoutError:
                    event = None
                now_mono = loop.time()
                wall = time.time()
                state_changed = False

                if event is not None:
                    event_type = event.get("type")
                    slot = event.get("slot")
                    timestamp = float(event.get("timestamp") or wall)
                    if event_type == "analysis":
                        self._apply_analysis(slot, event["analysis"])
                        state_changed = True
                    elif event_type == "stream_live":
                        self._apply_stream_live(slot, event.get("info") or {}, timestamp)
                        state_changed = True
                    elif event_type == "offline":
                        self._apply_offline(slot, str(event.get("reason") or "Stream offline"), timestamp)
                        state_changed = True
                    elif event_type == "audio":
                        self._apply_audio(slot, event.get("result") or {}, timestamp)
                        state_changed = True
                    elif event_type == "stream_error":
                        self._apply_offline(slot, str(event.get("error") or "Stream error"), timestamp)
                        state_changed = True

                # Force an end if neither stream connected within the connect timeout.
                any_frames = any(self.player_state[s]["snapshot"] for s in SLOTS)
                if (
                    self.forced_end_reason is None
                    and not any_frames
                    and now_mono - run_started >= self.settings.stream_connect_timeout_seconds
                ):
                    await self._recompute(queue, now_mono, force_end_reason="streams_offline")
                    if self._completed:
                        break

                # If both streams are offline after being seen, wait a reconnect window then end.
                offline_all = all(self.player_state[s]["stream"].get("offline") for s in SLOTS)
                if offline_all and any_frames and self.forced_end_reason is None:
                    since = max(
                        (self.offline_since[s] or now_mono) for s in SLOTS
                    )
                    if now_mono - since >= self.settings.offline_retry_seconds * 2:
                        await self._recompute(queue, now_mono, force_end_reason="streams_ended")
                        if self._completed:
                            break

                # One player never connected: stop waiting after the connect timeout so
                # the match does not occupy a worker slot indefinitely.
                if self.forced_end_reason is None and self.any_end is False:
                    for s in SLOTS:
                        never_seen = not self.player_state[s]["snapshot"]
                        offline_at = self.offline_since.get(s)
                        if (
                            never_seen
                            and self.player_state[s]["stream"].get("offline")
                            and offline_at is not None
                            and now_mono - offline_at >= self.settings.stream_connect_timeout_seconds
                        ):
                            await self._recompute(queue, now_mono, force_end_reason="streams_offline")
                            if self._completed:
                                break
                    if self._completed:
                        break

                # Hard cap so a misbehaving stream cannot occupy a worker slot forever.
                if now_mono - run_started >= self.settings.max_wager_duration_seconds:
                    await self._recompute(queue, now_mono, force_end_reason="timeout")
                    if self._completed:
                        break

                if state_changed:
                    finalized = await self._recompute(queue, now_mono)
                    if finalized:
                        break
                elif (
                    self.final_grace_started is not None
                    and now_mono - self.final_grace_started >= self.settings.final_grace_seconds - 1e-9
                ):
                    # Tick grace expiry even when no new frames arrive.
                    finalized = await self._recompute(queue, now_mono)
                    if finalized:
                        break
                elif now_mono - last_emit_mono >= 2.0 and self.last_eval is not None:
                    # Periodically refresh updated_at for heartbeat/spectator consumers.
                    last_emit_mono = now_mono
                    await self._emit_update(evaluation=self.last_eval)

                if not any(not task.done() for task in tasks) and not self._completed:
                    # Both stream loops ended unexpectedly; finish cleanly.
                    await self._recompute(queue, now_mono, force_end_reason="streams_ended")
                    if self._completed:
                        break

        except asyncio.CancelledError:
            self._log_event("worker_cancelled", None, time.time())
            raise
        except Exception as exc:
            logger.exception("Worker fatal error for match %s", self.job.match_id)
            await self._finalize_failure(str(exc))
        finally:
            if self._stop_event is not None:
                self._stop_event.set()
            all_tasks = list(tasks) + list(self._child_tasks)
            for task in all_tasks:
                if not task.done():
                    task.cancel()
            if all_tasks:
                await asyncio.gather(*all_tasks, return_exceptions=True)
            self._latest_frames.clear()
            for analyzer in self.analyzers.values():
                analyzer.lock_state()

        return self._finalized_payload

    # Exposed for tests/main.
    @property
    def final_payload(self) -> dict[str, Any] | None:
        return self._finalized_payload

    @property
    def snapshot(self) -> dict[str, Any] | None:
        return self._last_snapshot or self._build_snapshot()
