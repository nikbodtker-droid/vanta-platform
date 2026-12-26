"""Module A — Pre-match stream, VOD and clip gatekeeper + stream markers.

Part 1 of the AI referee pipeline. Every check uses only the public Twitch HLS
feed, the Twitch Helix API and local Streamlink / FFprobe / FFmpeg / OCR tools.
No in-game APIs, overlays or client hooks are used.

Checks
------
* live     ``GET /helix/streams`` -> ``type == "live"``; stores ``started_at``.
* vod      ``GET /helix/videos?type=archive&first=1`` -> an archive VOD exists
           whose ``created_at`` is within 2 minutes of the stream ``started_at``.
* clips    ``POST /helix/clips`` -> pass only on ``202 Accepted`` and save the
           clip URL; ``403`` / ``404`` reject and ask the player to enable Clips.
* quality  Streamlink is locked to ``720p30``, ``720p60`` or ``1080p60`` (never
           480p or lower); FFprobe samples 5 seconds and enforces
           >= 2500 / 4500 / 6000 kbps.
* hud      the player's in-game gamertag is visible on stream (no webcam block
           and no Streamer/Anonymous Mode).

Markers
-------
``POST /helix/streams/markers`` at match start and match end. Markers need a
broadcaster user access token with ``channel:manage:broadcast``
(``TWITCH_USER_ACCESS_TOKEN`` or ``user_access_token`` in the request).

Endpoints
---------
``POST /gatekeeper/preflight``
``POST /gatekeeper/markers``
``GET  /gatekeeper/health``

There is no mock or simulated Twitch data here: missing credentials fail with
a clear error and code. Results are returned as JSON; Part 2 persists them to
the Supabase tables (match_telemetry, ai_evidence_artifacts, anti_cheat_signals).
"""

from __future__ import annotations

import difflib
import inspect
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import threading
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable, Literal, Sequence

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict, Field, model_validator

try:  # works both as ``from gatekeeper import ...`` and ``from .gatekeeper import ...``
    from twitch_auth import HELIX_BASE, OAUTH_URL, extract_channel
    from helix_queue import HelixRateQueue, get_helix_rate_queue
except ImportError:  # pragma: no cover - package-style import
    from .twitch_auth import HELIX_BASE, OAUTH_URL, extract_channel
    from .helix_queue import HelixRateQueue, get_helix_rate_queue

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
ALLOWED_QUALITY_TIERS: tuple[str, ...] = ("1080p60", "720p60", "720p30")
# Streamlink quality keys that map to each allowed tier, highest tier first.
# Twitch's Streamlink plugin names the 720p30 stream "720p" (and some builds "720p30").
STREAMLINK_QUALITY_KEYS: dict[str, tuple[str, ...]] = {
    "1080p60": ("1080p60",),
    "720p60": ("720p60",),
    "720p30": ("720p", "720p30"),
}
MIN_BITRATE_KBPS: dict[str, float] = {"720p30": 2500.0, "720p60": 4500.0, "1080p60": 6000.0}
VOD_TOLERANCE_SECONDS = 120.0
DEFAULT_HUD_SIMILARITY = 0.82
CLIP_URL_PREFIX = "https://clips.twitch.tv/"
STREAMER_MODE_RE = re.compile(r"\b(streamer\s*mode|anonymous\s*mode|anonymous)\b", re.IGNORECASE)

_EPOCH = timezone.utc


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------
class GatekeeperError(RuntimeError):
    """Base error for a gatekeeper check that could not run."""

    code = "gatekeeper_error"

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        if code:
            self.code = code


class HelixError(GatekeeperError):
    """Twitch Helix call failed (missing credentials, HTTP error, ...)."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        code: str = "helix_error",
        detail: str | None = None,
    ) -> None:
        super().__init__(message, code=code)
        self.status_code = status_code
        self.detail = detail or message


class StreamQualityError(GatekeeperError):
    """Streamlink / FFprobe could not list, lock, resolve or sample the stream."""

    code = "quality_probe_failed"


class HudCheckUnavailable(GatekeeperError):
    """The local frame capture or OCR engine needed for the HUD check is unavailable."""

    code = "hud_check_unavailable"


# ---------------------------------------------------------------------------
# Small pure helpers
# ---------------------------------------------------------------------------
def utc_now_iso() -> str:
    return datetime.now(_EPOCH).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_twitch_ts(value: Any) -> datetime | None:
    """Parse an ISO-8601 timestamp from Helix (``2026-12-25T01:02:03Z``)."""
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=_EPOCH)
    return parsed.astimezone(_EPOCH)


def parse_fps(value: Any) -> float | None:
    """Parse an FFprobe frame-rate string such as ``60/1`` or ``30000/1001``."""
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if value > 0 else None
    text = str(value).strip()
    if not text:
        return None
    try:
        if "/" in text:
            num, den = text.split("/", 1)
            denominator = float(den)
            if denominator <= 0:
                return None
            fps = float(num) / denominator
        else:
            fps = float(text)
    except (TypeError, ValueError, ZeroDivisionError):
        return None
    return fps if fps > 0 else None


def _loads_json(text: str) -> Any:
    text = (text or "").strip()
    if not text:
        raise ValueError("empty JSON payload")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        if start >= 0:
            return json.loads(text[start:])
        raise


def _tail(text: str, limit: int = 400) -> str:
    cleaned = " ".join((text or "").split())
    return cleaned[-limit:] if len(cleaned) > limit else cleaned


# ---------------------------------------------------------------------------
# Pure TS / Streamlink / FFprobe / HUD evaluation (directly unit-testable)
# ---------------------------------------------------------------------------
def _check(
    check_id: str,
    label: str,
    status: Literal["pass", "fail", "skipped"],
    code: str,
    message: str,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "id": check_id,
        "label": label,
        "status": status,
        "code": code,
        "message": message,
        "data": data or {},
    }


def choose_streamlink_quality(qualities: Iterable[str]) -> tuple[str, str]:
    """Pick the highest allowed Streamlink quality key from ``qualities``.

    Only 1080p60, 720p60 and 720p30 (Streamlink key ``720p``) are ever returned.
    480p, 360p, 160p, audio_only and any other quality are ignored. Raises
    :class:`StreamQualityError` when no allowed quality is offered.
    """
    available = {str(item).strip() for item in qualities if str(item).strip()}
    for tier in ALLOWED_QUALITY_TIERS:
        for key in STREAMLINK_QUALITY_KEYS[tier]:
            if key in available:
                return key, tier
    offered = ", ".join(sorted(available)) or "none"
    raise StreamQualityError(
        "Streamlink did not offer an allowed quality (720p30, 720p60 or 1080p60). "
        f"Offered: {offered}. The gatekeeper never falls back to 480p or lower; "
        "raise the Twitch stream output to 720p30, 720p60 or 1080p60 and retry."
    )


def parse_ffprobe_sample(payload: Any, sample_seconds: float = 5.0) -> dict[str, Any]:
    """Turn FFprobe ``-show_entries packet=size,duration_time:stream=width,height,...`` JSON into a sample."""
    if not isinstance(payload, dict):
        raise StreamQualityError("FFprobe returned an unexpected payload.")
    streams = payload.get("streams") or []
    stream = streams[0] if streams and isinstance(streams[0], dict) else {}
    try:
        width = int(stream.get("width") or 0)
        height = int(stream.get("height") or 0)
    except (TypeError, ValueError):
        width, height = 0, 0
    fps = parse_fps(stream.get("avg_frame_rate")) or parse_fps(stream.get("r_frame_rate"))
    packets = [packet for packet in (payload.get("packets") or []) if isinstance(packet, dict)]
    total_bytes = 0
    duration = 0.0
    for packet in packets:
        try:
            total_bytes += int(packet.get("size") or 0)
        except (TypeError, ValueError):
            continue
        try:
            duration += float(packet.get("duration_time") or 0.0)
        except (TypeError, ValueError):
            continue
    if duration <= 0.05 and fps and packets:
        duration = len(packets) / fps
    if duration <= 0.05:
        duration = float(sample_seconds)
    bitrate_kbps = (total_bytes * 8.0) / duration / 1000.0
    return {
        "width": width,
        "height": height,
        "fps": round(fps, 2) if fps else None,
        "packets": len(packets),
        "sample_seconds": round(duration, 2),
        "total_bytes": total_bytes,
        "bitrate_kbps": round(bitrate_kbps, 1),
    }


def classify_quality(width: int, height: int, fps: float | None) -> tuple[str | None, str]:
    """Map measured geometry to an allowed tier (``720p30`` / ``720p60`` / ``1080p60``)."""
    if width <= 0 or height <= 0:
        return None, "resolution_unknown"
    if height < 720:
        return None, "low_resolution"
    if height > 1200:
        return None, "resolution_not_allowed"
    if height >= 1080:
        if fps is None:
            return None, "fps_unknown"
        if fps < 50:
            return None, "fps_not_allowed"
        return "1080p60", "ok"
    if 720 <= height < 900:
        if fps is None:
            return None, "fps_unknown"
        if fps >= 50:
            return "720p60", "ok"
        if fps >= 24:
            return "720p30", "ok"
        return None, "fps_not_allowed"
    return None, "resolution_not_allowed"


def evaluate_quality_sample(
    sample: dict[str, Any],
    thresholds: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Enforce the resolution / fps tier and its minimum bitrate on an FFprobe sample."""
    limits = {**MIN_BITRATE_KBPS, **(thresholds or {})}
    width = int(sample.get("width") or 0)
    height = int(sample.get("height") or 0)
    raw_fps = sample.get("fps")
    fps = float(raw_fps) if isinstance(raw_fps, (int, float)) and raw_fps else None
    measured = float(sample.get("bitrate_kbps") or 0.0)
    tier, code = classify_quality(width, height, fps)
    base = {
        "tier": tier,
        "measured_kbps": round(measured, 1),
        "width": width,
        "height": height,
        "fps": round(fps, 1) if fps else None,
        "sample_seconds": sample.get("sample_seconds"),
    }
    if tier is None:
        if code == "low_resolution":
            message = (
                f"Resolution {width}x{height} is too low. Use 720p30, 720p60 or 1080p60; "
                "480p or lower is never allowed."
            )
        elif code == "fps_unknown":
            message = "FFprobe could not read the video frame rate, so the quality tier cannot be verified."
        elif code == "fps_not_allowed":
            message = (
                f"{width}x{height} at {fps:.0f} fps is not an allowed quality. "
                "Streamlink is locked to 720p30, 720p60 or 1080p60."
            )
        elif code == "resolution_unknown":
            message = "FFprobe returned no video resolution for the sampled stream."
        else:
            message = (
                f"{width}x{height} is not an allowed quality tier. "
                "Streamlink is locked to 720p30, 720p60 or 1080p60."
            )
        return {**base, "passed": False, "code": code, "required_kbps": None, "message": message}
    required = float(limits[tier])
    passed = measured + 1e-6 >= required
    if passed:
        message = (
            f"{tier} verified: {measured:.0f} kbps at {width}x{height} @ {fps:.0f} fps "
            f"(minimum {required:.0f} kbps)."
        )
        return {**base, "passed": True, "code": "ok", "required_kbps": required, "message": message}
    return {
        **base,
        "passed": False,
        "code": "bitrate_too_low",
        "required_kbps": required,
        "message": (
            f"Bitrate {measured:.0f} kbps is below the {required:.0f} kbps minimum for {tier} "
            f"({width}x{height} @ {fps:.0f} fps). Raise the Twitch stream bitrate and retry."
        ),
    }


def evaluate_vod(
    vod: dict[str, Any] | None,
    started_at: Any,
    tolerance_seconds: float = VOD_TOLERANCE_SECONDS,
) -> dict[str, Any]:
    """Check that the latest archive VOD exists and was created within 2 minutes of ``started_at``."""
    if not vod:
        return {
            "passed": False,
            "code": "vod_disabled",
            "message": (
                "No archive VOD found for this channel. Past broadcasts (VODs) are disabled or the archive "
                "is not ready. Ask the player to enable 'Store past broadcasts' in the Twitch Creator "
                "Dashboard (Settings -> Stream), go live again, then retry."
            ),
            "data": {},
        }
    created = parse_twitch_ts(vod.get("created_at"))
    started = parse_twitch_ts(started_at)
    data = {
        "vod_id": vod.get("id"),
        "vod_url": vod.get("url"),
        "title": vod.get("title"),
        "created_at": vod.get("created_at"),
        "started_at": started_at if isinstance(started_at, str) else None,
        "duration": vod.get("duration"),
        "viewable": vod.get("viewable"),
        "tolerance_seconds": tolerance_seconds,
    }
    if created is None or started is None:
        return {
            "passed": False,
            "code": "vod_timestamp_unreadable",
            "message": "The archive VOD or the live stream start time has no readable timestamp.",
            "data": data,
        }
    delta = (created - started).total_seconds()
    data["delta_seconds"] = round(delta, 1)
    if abs(delta) > tolerance_seconds + 1e-6:
        return {
            "passed": False,
            "code": "vod_mismatch",
            "message": (
                f"The latest archive VOD was created {delta:+.0f}s from the live stream start; it must be "
                f"within {tolerance_seconds:.0f}s (2 minutes). VODs may be disabled or delayed, or the archive "
                "belongs to another broadcast."
            ),
            "data": data,
        }
    return {
        "passed": True,
        "code": "ok",
        "message": (
            f"Archive VOD {vod.get('id')} exists; created_at is within {abs(delta):.0f}s of stream started_at."
        ),
        "data": data,
    }


def _fallback_similarity(observed: str, expected: str) -> float:
    """Lightweight gamertag similarity used only when ocr_readers cannot be imported."""
    def canon(value: str) -> str:
        return re.sub(r"[^A-Z0-9#]", "", (value or "").upper())

    a, b = canon(observed), canon(expected)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if len(a) <= len(b) + 2:
        return difflib.SequenceMatcher(None, a, b).ratio()
    best = 0.0
    min_len = max(1, len(b) - 4)
    max_len = min(len(a), len(b) + 6)
    for length in range(min_len, max_len + 1):
        for start in range(0, len(a) - length + 1):
            score = difflib.SequenceMatcher(None, a[start : start + length], b).ratio()
            if score > best:
                best = score
                if best >= 0.995:
                    return best
    return best


def gamertag_similarity(observed: str, expected: str) -> float:
    """Use the shared OCR gamertag matcher (canonicalizes confusable OCR characters)."""
    try:
        from ocr_readers import gamertag_similarity as shared_similarity

        return float(shared_similarity(observed, expected))
    except Exception:
        return float(_fallback_similarity(observed, expected))


def evaluate_hud_texts(
    expected_gamertag: str,
    texts: Sequence[str],
    threshold: float = DEFAULT_HUD_SIMILARITY,
) -> dict[str, Any]:
    """Decide whether the in-game gamertag is visible in the OCR text read from the HUD."""
    expected = (expected_gamertag or "").strip()
    candidates = [text.strip() for text in texts if isinstance(text, str) and text.strip()]
    if not expected:
        return {
            "passed": False,
            "code": "gamertag_required",
            "message": "in_game_gamertag is required for the pre-match HUD check.",
            "expected": None,
            "observed": None,
            "similarity": 0.0,
            "threshold": threshold,
        }
    best_text: str | None = None
    best_score = 0.0
    for text in candidates:
        score = gamertag_similarity(text, expected)
        if score > best_score:
            best_score = score
            best_text = text
    base = {
        "expected": expected,
        "observed": best_text,
        "similarity": round(best_score, 4),
        "threshold": threshold,
    }
    if best_text is not None and best_score + 1e-9 >= threshold:
        return {
            **base,
            "passed": True,
            "code": "ok",
            "message": f"In-game gamertag '{expected}' is visible on stream (OCR match {best_score:.2f}).",
        }
    if any(STREAMER_MODE_RE.search(text) for text in candidates):
        return {
            **base,
            "passed": False,
            "code": "streamer_mode",
            "message": (
                "Streamer/Anonymous Mode text was found on stream and the in-game gamertag "
                f"'{expected}' is not visible. Turn off Streamer/Anonymous Mode in the game's "
                "settings so the HUD gamertag is shown, then retry."
            ),
        }
    return {
        **base,
        "passed": False,
        "code": "gamertag_not_visible",
        "message": (
            f"In-game gamertag '{expected}' is not visible in the HUD (best OCR match {best_score:.2f}, "
            f"need {threshold:.2f}). A webcam or overlay may cover the HUD, or Streamer/Anonymous Mode may "
            "hide the gamertag. Show the uncropped in-game HUD with the gamertag visible and disable "
            "Streamer/Anonymous Mode, then retry."
        ),
    }


# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value >= 0 else default


def _env_int(name: str, default: int, *, minimum: int = 0) -> int:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    try:
        value = int(float(raw))
    except ValueError:
        return default
    return value if value >= minimum else default


def _env_str(name: str, default: str) -> str:
    raw = os.environ.get(name)
    return raw.strip() if raw and raw.strip() else default


def parse_user_token_map(raw: str | None) -> dict[str, str]:
    """Parse ``TWITCH_USER_ACCESS_TOKENS``: JSON object mapping Twitch login -> user access token."""
    if not raw or not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except (ValueError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    tokens: dict[str, str] = {}
    for login, token in data.items():
        if isinstance(login, str) and isinstance(token, str) and login.strip() and token.strip():
            tokens[login.strip().lower()] = token.strip()
    return tokens


@dataclass(frozen=True)
class GatekeeperConfig:
    twitch_client_id: str | None = None
    twitch_client_secret: str | None = None
    twitch_user_access_token: str | None = None
    # Per-channel broadcaster user access tokens (login -> token) for stream markers on
    # both players' channels in H2H matches and many channels in tournament brackets.
    twitch_user_access_tokens: dict[str, str] = field(default_factory=dict)
    # Optional refresh tokens (login -> refresh_token, plus one default) used to
    # refresh expired user OAuth tokens before Module A checks / stream markers.
    twitch_refresh_token: str | None = None
    twitch_user_refresh_tokens: dict[str, str] = field(default_factory=dict)
    # Optional Supabase service-role token store (table: twitch_oauth_tokens).
    supabase_url: str | None = None
    supabase_service_role_key: str | None = None
    streamlink_bin: str = "streamlink"
    ffprobe_bin: str = "ffprobe"
    ffmpeg_bin: str = "ffmpeg"
    vod_tolerance_seconds: float = VOD_TOLERANCE_SECONDS
    min_720p30_kbps: float = 2500.0
    min_720p60_kbps: float = 4500.0
    min_1080p60_kbps: float = 6000.0
    hud_similarity: float = DEFAULT_HUD_SIMILARITY
    hud_frames: int = 3
    sample_seconds: float = 5.0
    command_timeout_seconds: float = 30.0

    @classmethod
    def from_env(cls) -> "GatekeeperConfig":
        return cls(
            twitch_client_id=(os.environ.get("TWITCH_CLIENT_ID") or "").strip() or None,
            twitch_client_secret=(os.environ.get("TWITCH_CLIENT_SECRET") or "").strip() or None,
            twitch_user_access_token=(os.environ.get("TWITCH_USER_ACCESS_TOKEN") or "").strip() or None,
            twitch_user_access_tokens=parse_user_token_map(os.environ.get("TWITCH_USER_ACCESS_TOKENS")),
            twitch_refresh_token=(os.environ.get("TWITCH_REFRESH_TOKEN") or "").strip() or None,
            twitch_user_refresh_tokens=parse_user_token_map(os.environ.get("TWITCH_USER_REFRESH_TOKENS")),
            supabase_url=(os.environ.get("SUPABASE_URL") or "").strip() or None,
            supabase_service_role_key=(os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or "").strip() or None,
            streamlink_bin=_env_str("STREAMLINK_BIN", "streamlink"),
            ffprobe_bin=_env_str("FFPROBE_BIN", "ffprobe"),
            ffmpeg_bin=_env_str("FFMPEG_BIN", "ffmpeg"),
            vod_tolerance_seconds=_env_float("GATEKEEPER_VOD_TOLERANCE_SECONDS", VOD_TOLERANCE_SECONDS),
            min_720p30_kbps=_env_float("GATEKEEPER_MIN_720P30_KBPS", 2500.0),
            min_720p60_kbps=_env_float("GATEKEEPER_MIN_720P60_KBPS", 4500.0),
            min_1080p60_kbps=_env_float("GATEKEEPER_MIN_1080P60_KBPS", 6000.0),
            hud_similarity=_env_float("GATEKEEPER_HUD_SIMILARITY", DEFAULT_HUD_SIMILARITY),
            hud_frames=max(1, _env_int("GATEKEEPER_HUD_FRAMES", 3, minimum=1)),
            sample_seconds=max(1.0, _env_float("GATEKEEPER_SAMPLE_SECONDS", 5.0)),
            command_timeout_seconds=max(5.0, _env_float("GATEKEEPER_COMMAND_TIMEOUT_SECONDS", 30.0)),
        )

    def thresholds(self) -> dict[str, float]:
        return {
            "720p30": self.min_720p30_kbps,
            "720p60": self.min_720p60_kbps,
            "1080p60": self.min_1080p60_kbps,
        }


# ---------------------------------------------------------------------------
# Twitch Helix client (real API only, no mock mode)
# ---------------------------------------------------------------------------
logger = logging.getLogger("vanta.gatekeeper")


class SupabaseTwitchTokenStore:
    """Best-effort service-role store for Twitch OAuth tokens (twitch_oauth_tokens).

    The table has RLS with no client policies, so only the service role can read
    or write access/refresh tokens. Refresh failures never crash the gatekeeper;
    they are reported in the readiness result instead.
    """

    def __init__(
        self,
        base_url: str,
        service_role_key: str,
        *,
        timeout: float = 10.0,
        http_client: Any | None = None,
    ) -> None:
        self.base_url = (base_url or "").rstrip("/")
        self._key = (service_role_key or "").strip()
        self.timeout = timeout
        self._http = http_client

    def _send(self, method: str, path: str, *, params: dict[str, str] | None = None, json_body: Any = None, headers: dict[str, str] | None = None) -> Any:
        base_headers = {
            "apikey": self._key,
            "Authorization": f"Bearer {self._key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        }
        if headers:
            base_headers.update(headers)
        url = f"{self.base_url}{path}"
        if self._http is not None:
            return self._http.request(method, url, params=params, headers=base_headers, json=json_body, timeout=self.timeout)
        return httpx.request(method, url, params=params, headers=base_headers, json=json_body, timeout=self.timeout)

    def load(self, login: str) -> dict[str, Any] | None:
        if not self.base_url or not self._key:
            return None
        try:
            response = self._send(
                "GET", "/rest/v1/twitch_oauth_tokens",
                params={"login": f"eq.{login.lower()}", "select": "*", "limit": "1"},
            )
            if int(getattr(response, "status_code", 0) or 0) >= 400:
                return None
            rows = response.json() or []
        except Exception as exc:
            logger.debug("Twitch token store load failed for %s: %s", login, exc)
            return None
        if not isinstance(rows, list) or not rows or not isinstance(rows[0], dict):
            return None
        row = rows[0]
        return {
            "access_token": row.get("access_token"),
            "refresh_token": row.get("refresh_token"),
            "expires_at": row.get("expires_at"),
            "twitch_user_id": row.get("twitch_user_id"),
        }

    def save(self, login: str, record: dict[str, Any]) -> bool:
        if not self.base_url or not self._key:
            return False
        expires_at = record.get("expires_at")
        expires_iso: str | None = None
        if isinstance(expires_at, (int, float)):
            expires_iso = datetime.fromtimestamp(float(expires_at), tz=_EPOCH).isoformat().replace("+00:00", "Z")
        elif isinstance(expires_at, str) and expires_at.strip():
            expires_iso = expires_at.strip()
        payload: dict[str, Any] = {
            "login": login.lower(),
            "access_token": record.get("access_token"),
            "refresh_token": record.get("refresh_token"),
            "expires_at": expires_iso,
        }
        if record.get("twitch_user_id"):
            payload["twitch_user_id"] = str(record["twitch_user_id"])
        try:
            response = self._send(
                "POST", "/rest/v1/twitch_oauth_tokens",
                params={"on_conflict": "login"},
                json_body=payload,
                headers={"Prefer": "resolution=merge-duplicates,return=minimal"},
            )
            return int(getattr(response, "status_code", 0) or 0) < 400
        except Exception as exc:
            logger.warning("Twitch token store save failed for %s: %s", login, exc)
            return False


class HelixClient:
    """Minimal Twitch Helix client for the gatekeeper.

    Uses the app access token (client credentials) for read calls and clip
    creation. Stream markers use a user access token (``channel:manage:broadcast``).
    User tokens are refreshed automatically through ``refresh_token`` when they
    are expired (or when Helix returns HTTP 401) before Module A checks/markers.
    ``POST /helix/clips`` and ``POST /helix/streams/markers`` are routed through
    the shared rate-limited queue so burst bracket starts stay inside Twitch limits.
    """

    def __init__(
        self,
        client_id: str | None,
        client_secret: str | None,
        user_access_token: str | None = None,
        *,
        user_access_tokens: dict[str, str] | None = None,
        user_refresh_tokens: dict[str, str] | None = None,
        refresh_token: str | None = None,
        token_store: SupabaseTwitchTokenStore | None = None,
        initial_tokens: dict[str, dict[str, Any]] | None = None,
        rate_queue: HelixRateQueue | None = None,
        timeout: float = 10.0,
        http_client: Any | None = None,
    ) -> None:
        self.client_id = (client_id or "").strip() or None
        self.client_secret = (client_secret or "").strip() or None
        self.user_access_token = (user_access_token or "").strip() or None
        self.user_access_tokens = {
            str(login).strip().lower(): str(token).strip()
            for login, token in (user_access_tokens or {}).items()
            if str(login).strip() and str(token).strip()
        }
        self.user_refresh_tokens = {
            str(login).strip().lower(): str(token).strip()
            for login, token in (user_refresh_tokens or {}).items()
            if str(login).strip() and str(token).strip()
        }
        self.refresh_token = (refresh_token or "").strip() or None
        self.token_store = token_store
        self.rate_queue = rate_queue or get_helix_rate_queue()
        self.timeout = timeout
        self._http = http_client
        self._app_token: str | None = None
        self._app_token_expires_at = 0.0
        self._app_token_lock = threading.RLock()
        self.app_token_refreshes = 0
        self._token_records: dict[str, dict[str, Any]] = {}
        self._store_loaded: set[str] = set()
        self._fresh_check_done: set[str] = set()
        self.refresh_count = 0
        self.last_refresh: dict[str, Any] | None = None
        for login, record in (initial_tokens or {}).items():
            if isinstance(record, dict):
                self._remember_token(login, record)
        for login, token in self.user_access_tokens.items():
            self._token_records.setdefault(login, {})["access_token"] = token

    # -- OAuth token cache / refresh ---------------------------------------
    def _remember_token(self, channel: str, record: dict[str, Any]) -> None:
        login = (extract_channel(channel) or channel or "").strip().lower()
        if not login:
            return
        current = self._token_records.setdefault(login, {})
        access = record.get("access_token")
        if isinstance(access, str) and access.strip():
            current["access_token"] = access.strip()
            self.user_access_tokens[login] = access.strip()
        refresh = record.get("refresh_token")
        if isinstance(refresh, str) and refresh.strip():
            current["refresh_token"] = refresh.strip()
            self.user_refresh_tokens[login] = refresh.strip()
        if record.get("twitch_user_id"):
            current["twitch_user_id"] = str(record["twitch_user_id"])
        raw_exp = record.get("expires_at")
        expires: float | None = None
        if isinstance(raw_exp, (int, float)) and not isinstance(raw_exp, bool):
            expires = float(raw_exp)
        elif isinstance(raw_exp, str) and raw_exp.strip():
            text = raw_exp.strip()
            try:
                expires = float(text)
            except ValueError:
                parsed = parse_twitch_ts(text)
                if parsed is not None:
                    expires = parsed.timestamp()
        if expires is not None:
            current["expires_at"] = expires

    def _load_store(self, login: str) -> None:
        if self.token_store is None or login in self._store_loaded:
            return
        self._store_loaded.add(login)
        try:
            record = self.token_store.load(login)
        except Exception:
            record = None
        if isinstance(record, dict) and record.get("access_token"):
            self._remember_token(login, record)

    def _refresh_token_for(self, login: str) -> str | None:
        return self.user_refresh_tokens.get(login) or self.refresh_token

    def _token_record(self, login: str) -> dict[str, Any]:
        return self._token_records.get(login, {})

    def refresh_user_token(self, channel: str) -> str:
        """Refresh a user access token through ``grant_type=refresh_token``.

        Persists the rotated access/refresh token to the optional Supabase token
        store (best effort) and updates the in-memory per-channel token map.
        """
        login = (extract_channel(channel) or channel or "").strip().lower()
        self._load_store(login)
        self._require_credentials()
        refresh = self._refresh_token_for(login)
        if not refresh:
            raise HelixError(
                f"No Twitch refresh token is configured for '{login}'. Set TWITCH_REFRESH_TOKEN or "
                "TWITCH_USER_REFRESH_TOKENS (or store one in twitch_oauth_tokens).",
                code="refresh_token_missing",
            )
        response = self._send(
            "POST",
            OAUTH_URL,
            params={
                "client_id": self.client_id or "",
                "client_secret": self.client_secret or "",
                "grant_type": "refresh_token",
                "refresh_token": refresh,
            },
        )
        payload = self._response_json(response)
        status = int(getattr(response, "status_code", 0) or 0)
        access = payload.get("access_token") if isinstance(payload, dict) else None
        if status != 200 or not isinstance(access, str) or not access.strip():
            detail = self._error_detail(payload, "no access_token in refresh response")
            raise HelixError(
                f"Twitch user token refresh failed (HTTP {status or '?'}): {detail}. "
                "Re-authorize the Twitch account to get a new refresh token.",
                status_code=status or None,
                code="token_refresh_failed",
                detail=detail,
            )
        try:
            expires_in = float(payload.get("expires_in", 3600) or 3600) if isinstance(payload, dict) else 3600.0
        except (TypeError, ValueError):
            expires_in = 3600.0
        now = datetime.now(_EPOCH).timestamp()
        new_refresh = None
        if isinstance(payload, dict):
            raw_refresh = payload.get("refresh_token")
            if isinstance(raw_refresh, str) and raw_refresh.strip():
                new_refresh = raw_refresh.strip()
        record = {
            "access_token": access.strip(),
            "refresh_token": new_refresh or refresh,
            "expires_at": now + expires_in,
            "twitch_user_id": self._token_record(login).get("twitch_user_id"),
        }
        self._remember_token(login, record)
        self._fresh_check_done.add(login)
        if self.token_store is not None:
            try:
                self.token_store.save(login, record)
            except Exception as exc:
                logger.warning("Persisting refreshed Twitch token failed for %s: %s", login, exc)
        self.refresh_count += 1
        self.last_refresh = {"login": login, "at": utc_now_iso(), "expires_at": record["expires_at"]}
        return record["access_token"]

    def ensure_user_token(self, channel: str, *, force: bool = False) -> str | None:
        """Return a valid user token, refreshing it first when due (or when forced)."""
        login = (extract_channel(channel) or channel or "").strip().lower()
        if not login:
            return None
        self._load_store(login)
        record = self._token_record(login)
        current = self.user_access_tokens.get(login) or self.user_access_token
        expires = record.get("expires_at") if isinstance(record.get("expires_at"), (int, float)) else None
        due = force or (expires is not None and float(expires) <= datetime.now(_EPOCH).timestamp() + 60.0)
        # Env-configured tokens carry no expiry metadata.  When a refresh token is
        # available, refresh once before the first Module A check so an expired
        # env token is replaced before preflight/markers run.
        unknown_expiry_due = (
            current is not None
            and expires is None
            and login not in self._fresh_check_done
            and bool(self._refresh_token_for(login))
        )
        if (due or unknown_expiry_due) and self._refresh_token_for(login):
            return self.refresh_user_token(login)
        if current:
            return current
        if self._refresh_token_for(login):
            return self.refresh_user_token(login)
        return None

    def prepare_user_token(self, channel: str) -> dict[str, Any]:
        """Refresh the channel user token before Module A checks; never raises."""
        login = (extract_channel(channel) or channel or "").strip().lower()
        before = self.refresh_count
        try:
            token = self.ensure_user_token(login)
            return {
                "login": login,
                "token_present": bool(token),
                "refresh_configured": bool(self._refresh_token_for(login)),
                "refreshed": self.refresh_count > before,
            }
        except HelixError as exc:
            return {
                "login": login,
                "token_present": bool(self.user_access_tokens.get(login) or self.user_access_token),
                "refresh_configured": bool(self._refresh_token_for(login)),
                "refreshed": False,
                "code": exc.code,
                "error": str(exc),
            }

    def token_for_channel(self, channel: str) -> str | None:
        """Return the marker token for a channel login: per-channel token first, then the default.

        Refreshes an expired user OAuth token through ``refresh_token`` first.
        """
        login = (extract_channel(channel) or channel or "").strip().lower()
        return self.ensure_user_token(login)

    # -- internals ----------------------------------------------------------
    def _require_credentials(self) -> None:
        if not self.client_id or not self.client_secret:
            raise HelixError(
                "Twitch Helix credentials are not configured. Set TWITCH_CLIENT_ID and "
                "TWITCH_CLIENT_SECRET in ai-referee/.env (no mock mode is available).",
                code="helix_not_configured",
            )

    def _send(
        self,
        method: str,
        url: str,
        *,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        json_body: Any | None = None,
    ) -> Any:
        try:
            if self._http is not None:
                return self._http.request(method, url, params=params, headers=headers, json=json_body, timeout=self.timeout)
            return httpx.request(method, url, params=params, headers=headers, json=json_body, timeout=self.timeout)
        except httpx.HTTPError as exc:
            raise HelixError(f"Twitch Helix request failed: {exc}", code="helix_unreachable") from exc
        except Exception as exc:  # fake/stub transports may raise anything
            raise HelixError(f"Twitch Helix request failed: {exc}", code="helix_unreachable") from exc

    @staticmethod
    def _error_detail(payload: Any, fallback: str) -> str:
        if isinstance(payload, dict):
            for key in ("message", "error", "detail"):
                value = payload.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()
        return fallback

    @staticmethod
    def _response_json(response: Any) -> Any:
        try:
            return response.json()
        except Exception:
            return None

    def _app_access_token(self, *, force_refresh: bool = False) -> str:
        """Return the cached OAuth app token, refreshing on expiry or 401."""
        self._require_credentials()
        with self._app_token_lock:
            now = datetime.now(_EPOCH).timestamp()
            if not force_refresh and self._app_token and self._app_token_expires_at > now + 30:
                return self._app_token
            response = self._send(
                "POST",
                OAUTH_URL,
                params={
                    "client_id": self.client_id or "",
                    "client_secret": self.client_secret or "",
                    "grant_type": "client_credentials",
                },
            )
            payload = self._response_json(response)
            status = int(getattr(response, "status_code", 0) or 0)
            if status != 200 or not isinstance(payload, dict) or not payload.get("access_token"):
                raise HelixError(
                    f"Twitch app token request failed (HTTP {status or '?'}): "
                    f"{self._error_detail(payload, 'no access_token in response')}",
                    status_code=status or None,
                    code="helix_auth_failed",
                )
            try:
                expires_in = float(payload.get("expires_in", 3600) or 3600)
            except (TypeError, ValueError):
                expires_in = 3600.0
            self._app_token = str(payload["access_token"])
            self._app_token_expires_at = now + expires_in
            if force_refresh:
                self.app_token_refreshes += 1
            return self._app_token

    def _request(
        self,
        method: str,
        path: str,
        params: dict[str, Any] | None = None,
        *,
        token: str | None = None,
        accept_statuses: tuple[int, ...] = (200,),
        error_code: str = "helix_error",
    ) -> tuple[int, Any]:
        self._require_credentials()
        uses_app_token = not token
        access_token = token or self._app_access_token()
        url = f"{HELIX_BASE}{path}"

        def dispatch(current_token: str) -> Any:
            headers = {"Client-Id": self.client_id or "", "Authorization": f"Bearer {current_token}"}
            if method == "POST" and path in ("/clips", "/streams/markers"):
                # Shared lightweight rate-limit queue: simultaneous bracket starts
                # (clip checks, evidence backup clips, stream markers) are throttled.
                return self.rate_queue.run(
                    self._send, method, url, params=params, headers=headers, json_body=None
                )
            return self._send(method, url, params=params, headers=headers, json_body=None)

        response = dispatch(access_token)
        status = int(getattr(response, "status_code", 0) or 0)
        if status == 401 and uses_app_token:
            # Cached app token was revoked/expired early: refresh once and retry
            # GET /streams, GET /videos, POST /clips (and GET /users) automatically.
            access_token = self._app_access_token(force_refresh=True)
            response = dispatch(access_token)
            status = int(getattr(response, "status_code", 0) or 0)
        payload = self._response_json(response)
        if status not in accept_statuses:
            detail = self._error_detail(payload, f"HTTP {status}")
            raise HelixError(
                f"Twitch Helix {method} {path} failed with HTTP {status}: {detail}",
                status_code=status,
                code=error_code,
                detail=detail,
            )
        return status, payload if payload is not None else {}

    # -- public API calls ---------------------------------------------------
    def get_user(self, login: str) -> dict[str, Any] | None:
        _, payload = self._request("GET", "/users", {"login": login})
        users = payload.get("data") if isinstance(payload, dict) else None
        if isinstance(users, list) and users and isinstance(users[0], dict):
            return users[0]
        return None

    def get_stream(self, login: str) -> dict[str, Any] | None:
        """``GET /helix/streams?user_login=...`` -> the live stream row, or None when offline."""
        _, payload = self._request("GET", "/streams", {"user_login": login})
        streams = payload.get("data") if isinstance(payload, dict) else None
        if isinstance(streams, list) and streams and isinstance(streams[0], dict):
            return streams[0]
        return None

    def get_latest_archive_vod(self, user_id: str) -> dict[str, Any] | None:
        """``GET /helix/videos?user_id=...&type=archive&first=1`` -> newest archive VOD or None."""
        _, payload = self._request(
            "GET",
            "/videos",
            {"user_id": user_id, "type": "archive", "first": 1, "sort": "time"},
        )
        videos = payload.get("data") if isinstance(payload, dict) else None
        if isinstance(videos, list) and videos and isinstance(videos[0], dict):
            return videos[0]
        return None

    def create_clip(self, broadcaster_id: str) -> dict[str, Any]:
        """``POST /helix/clips`` -> pass only on 202 Accepted and return the clip URL."""
        try:
            status, payload = self._request(
                "POST",
                "/clips",
                {"broadcaster_id": broadcaster_id},
                accept_statuses=(202,),
                error_code="clips_disabled",
            )
        except HelixError as exc:
            if exc.status_code in (403, 404):
                raise HelixError(
                    f"Twitch refused to create the verification clip (HTTP {exc.status_code}): {exc.detail}. "
                    "Ask the player to enable Clips in the Twitch Creator Dashboard "
                    "(Settings -> Stream -> Clips), then retry.",
                    status_code=exc.status_code,
                    code="clips_disabled",
                    detail=exc.detail,
                ) from exc
            raise
        clips = payload.get("data") if isinstance(payload, dict) else None
        clip = clips[0] if isinstance(clips, list) and clips and isinstance(clips[0], dict) else {}
        clip_id = clip.get("id")
        clip_url = clip.get("url") or (f"{CLIP_URL_PREFIX}{clip_id}" if clip_id else None)
        return {
            "clip_id": clip_id,
            "clip_url": clip_url,
            "edit_url": clip.get("edit_url"),
            "status_code": status,
        }

    def create_stream_marker(
        self,
        user_id: str,
        description: str,
        duration_seconds: int | None = None,
        *,
        user_access_token: str | None = None,
        login: str | None = None,
    ) -> dict[str, Any]:
        """``POST /helix/streams/markers`` with a broadcaster user access token.

        When ``login`` is known, an expired token is refreshed before the call and
        a single HTTP 401 retry runs after a refresh-token exchange.
        """
        self._require_credentials()
        channel = (extract_channel(login) or login or "").strip().lower() if login else None
        token: str | None
        if user_access_token:
            token = user_access_token.strip() or None
        elif channel:
            token = (self.ensure_user_token(channel) or "").strip() or None
        else:
            token = (self.user_access_token or "").strip() or None
        if not token:
            raise HelixError(
                "A Twitch user access token is required to create stream markers. Set "
                "TWITCH_USER_ACCESS_TOKEN (scope channel:manage:broadcast) or pass user_access_token. "
                "App access tokens cannot create stream markers.",
                code="user_token_missing",
            )
        params: dict[str, Any] = {"user_id": user_id, "description": description}
        if duration_seconds is not None:
            params["duration"] = str(int(duration_seconds))
        try:
            status, payload = self._request(
                "POST",
                "/streams/markers",
                params,
                token=token,
                accept_statuses=(200,),
                error_code="marker_failed",
            )
        except HelixError as exc:
            if exc.status_code == 401 and channel and self._refresh_token_for(channel):
                token = self.refresh_user_token(channel)
                status, payload = self._request(
                    "POST",
                    "/streams/markers",
                    params,
                    token=token,
                    accept_statuses=(200,),
                    error_code="marker_failed",
                )
            else:
                raise
        markers = payload.get("data") if isinstance(payload, dict) else None
        marker = markers[0] if isinstance(markers, list) and markers and isinstance(markers[0], dict) else {}
        return {
            "marker_id": marker.get("id"),
            "created_at": marker.get("created_at"),
            "description": marker.get("description") or description,
            "position_seconds": marker.get("position_seconds"),
            "status_code": status,
        }


# ---------------------------------------------------------------------------
# Streamlink + FFprobe quality probe
# ---------------------------------------------------------------------------
@dataclass
class CommandResult:
    returncode: int
    stdout: str
    stderr: str


Runner = Callable[[Sequence[str], float], CommandResult]


def run_command(args: Sequence[str], timeout: float) -> CommandResult:
    """Run a local CLI tool and capture its text output."""
    try:
        completed = subprocess.run(
            list(args),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise GatekeeperError(
            f"Required tool '{args[0]}' was not found. Install it or set its *_BIN environment variable.",
            code="tool_missing",
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise GatekeeperError(
            f"Command timed out after {timeout:.0f}s: {' '.join(str(part) for part in args[:3])}",
            code="tool_timeout",
        ) from exc
    return CommandResult(completed.returncode or 0, completed.stdout or "", completed.stderr or "")


class StreamQualityProbe:
    """Streamlink quality lock + HLS URL resolve + 5-second FFprobe sample."""

    def __init__(self, config: GatekeeperConfig, runner: Runner = run_command) -> None:
        self.config = config
        self._runner = runner

    def list_qualities(self, channel_url: str) -> list[str]:
        result = self._runner([self.config.streamlink_bin, "--json", channel_url], self.config.command_timeout_seconds)
        if result.returncode != 0:
            raise StreamQualityError(
                f"Streamlink could not read the stream qualities: {_tail(result.stderr) or 'no error output'}"
            )
        try:
            data = _loads_json(result.stdout)
        except (ValueError, json.JSONDecodeError) as exc:
            raise StreamQualityError(f"Streamlink returned unreadable JSON: {exc}") from exc
        streams = data.get("streams") if isinstance(data, dict) else None
        if not isinstance(streams, dict) or not streams:
            error = data.get("error") if isinstance(data, dict) else None
            raise StreamQualityError(
                "Streamlink found no playable streams for this channel "
                f"({_tail(str(error)) if error else 'channel offline or not live'})."
            )
        return [str(key) for key in streams.keys()]

    def choose_quality(self, qualities: Iterable[str]) -> tuple[str, str]:
        return choose_streamlink_quality(qualities)

    def resolve_hls_url(self, channel_url: str, quality_key: str) -> str:
        result = self._runner(
            [self.config.streamlink_bin, "--stream-url", channel_url, quality_key],
            self.config.command_timeout_seconds,
        )
        if result.returncode != 0:
            raise StreamQualityError(
                f"Streamlink could not resolve {quality_key}: {_tail(result.stderr) or 'no error output'}"
            )
        candidates = [
            line.strip()
            for line in (result.stdout or "").splitlines()
            if line.strip().lower().startswith(("http://", "https://"))
        ]
        if not candidates:
            raise StreamQualityError(f"Streamlink returned no HLS URL for quality {quality_key}.")
        return candidates[-1]

    def ffprobe_command(self, hls_url: str) -> list[str]:
        seconds = max(1, int(round(self.config.sample_seconds)))
        return [
            self.config.ffprobe_bin,
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-read_intervals",
            f"%+{seconds}",
            "-show_entries",
            "packet=size,duration_time:stream=width,height,avg_frame_rate,r_frame_rate",
            "-of",
            "json",
            hls_url,
        ]

    def sample(self, hls_url: str) -> dict[str, Any]:
        result = self._runner(self.ffprobe_command(hls_url), max(self.config.command_timeout_seconds, 15.0))
        if result.returncode != 0:
            raise StreamQualityError(
                f"FFprobe could not sample the HLS stream: {_tail(result.stderr) or 'no error output'}"
            )
        try:
            payload = _loads_json(result.stdout)
        except (ValueError, json.JSONDecodeError) as exc:
            raise StreamQualityError(f"FFprobe returned unreadable JSON: {exc}") from exc
        return parse_ffprobe_sample(payload, self.config.sample_seconds)


# ---------------------------------------------------------------------------
# Pre-match HUD check (gamertag visible, no webcam block / Streamer Mode)
# ---------------------------------------------------------------------------
FrameReader = Callable[[str, int], list[Any]]
OcrRegionReader = Callable[[Any, dict[str, Any] | None], str | None]


def hud_regions_from_template(regions: Any) -> list[dict[str, Any]]:
    """Normalize OCR template regions to ``{"roi": {x,y,w,h}, "preprocess": ...}`` dicts."""
    if isinstance(regions, dict):
        regions = regions.get("regions") if isinstance(regions.get("regions"), list) else [regions]
    if not isinstance(regions, list):
        return []
    normalized: list[dict[str, Any]] = []
    for item in regions:
        if not isinstance(item, dict):
            continue
        raw_roi = item.get("roi") if isinstance(item.get("roi"), dict) else item
        try:
            roi = {
                "x": float(raw_roi["x"]),
                "y": float(raw_roi["y"]),
                "w": float(raw_roi["w"]),
                "h": float(raw_roi["h"]),
            }
        except (KeyError, TypeError, ValueError):
            continue
        if roi["x"] < 0 or roi["y"] < 0 or roi["w"] <= 0 or roi["h"] <= 0:
            continue
        if roi["x"] + roi["w"] > 1.0001 or roi["y"] + roi["h"] > 1.0001:
            continue
        entry: dict[str, Any] = {"roi": roi}
        if isinstance(item.get("preprocess"), dict):
            entry["preprocess"] = item["preprocess"]
        if isinstance(item.get("pattern"), str) and item["pattern"].strip():
            entry["pattern"] = item["pattern"].strip()
        normalized.append(entry)
    return normalized


class HudChecker:
    """Read the in-game HUD with local OCR and verify the expected gamertag is visible.

    ``frame_reader(hls_url, frame_count) -> list[frame]`` and
    ``ocr_region_reader(frame, region | None) -> str | None`` can be injected for
    tests. The defaults capture JPEG frames from the HLS URL with FFmpeg and run
    the local EasyOCR / PaddleOCR engine from :mod:`ocr_readers` lazily.
    """

    def __init__(
        self,
        config: GatekeeperConfig,
        *,
        frame_reader: FrameReader | None = None,
        ocr_region_reader: OcrRegionReader | None = None,
    ) -> None:
        self.config = config
        self._frame_reader = frame_reader
        self._ocr_region_reader = ocr_region_reader
        self._engine: Any | None = None
        self._confidence_gate = 0.90
        self.last_frame_count = 0

    # -- frame capture ------------------------------------------------------
    def _capture_frames(self, hls_url: str, frame_count: int) -> list[Any]:
        try:
            import cv2  # type: ignore  # lazy: heavy dependency
        except Exception as exc:  # pragma: no cover - depends on host packages
            raise HudCheckUnavailable(f"OpenCV (cv2) is not available for HUD frame capture: {exc}") from exc
        count = max(1, min(6, int(frame_count)))
        timeout = max(self.config.command_timeout_seconds, 10.0 + count)
        with tempfile.TemporaryDirectory(prefix="vanta-hud-") as tmp:
            pattern = str(Path(tmp) / "hud-%02d.jpg")
            args = [
                self.config.ffmpeg_bin,
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                hls_url,
                "-vf",
                "fps=1",
                "-frames:v",
                str(count),
                "-q:v",
                "2",
                pattern,
            ]
            try:
                completed = subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=False)
            except FileNotFoundError as exc:
                raise HudCheckUnavailable(
                    f"FFmpeg ('{self.config.ffmpeg_bin}') was not found; it is required to capture HUD frames."
                ) from exc
            except subprocess.TimeoutExpired as exc:
                raise HudCheckUnavailable(f"FFmpeg timed out after {timeout:.0f}s while capturing HUD frames.") from exc
            files = sorted(Path(tmp).glob("hud-*.jpg"))
            frames = []
            for file in files:
                frame = cv2.imread(str(file))
                if frame is not None:
                    frames.append(frame)
            if not frames:
                detail = _tail(completed.stderr or "")
                raise HudCheckUnavailable(
                    "FFmpeg could not capture any HUD frame from the live HLS stream."
                    + (f" FFmpeg said: {detail}" if detail else "")
                )
            return frames

    # -- OCR ----------------------------------------------------------------
    def _ocr_engine(self) -> Any:
        if self._engine is not None:
            return self._engine
        try:
            from config import Settings
            from ocr_readers import create_ocr_engine

            # Reuse the service Settings: its ``languages`` property returns a list
            # (EasyOCR / PaddleOCR reject a bare string such as "en").
            settings = Settings.from_env(load_env_file=False)
            self._confidence_gate = float(getattr(settings, "ocr_confidence_gate", 0.90))
            self._engine = create_ocr_engine(settings)
            return self._engine
        except Exception as exc:  # pragma: no cover - depends on host packages
            raise HudCheckUnavailable(
                f"The local OCR engine for the HUD check is not available ({exc}). "
                "Install the ai-referee requirements (EasyOCR or PaddleOCR)."
            ) from exc

    def _read_region(
        self,
        frame: Any,
        region: dict[str, Any] | None,
        engine: Any | None = None,
    ) -> str | None:
        try:
            from ocr_readers import (
                ROI,
                crop_and_preprocess,
                filter_tokens,
                merge_preprocess,
                run_ocr,
                to_bgr_for_ocr,
                tokens_text,
            )
        except Exception as exc:
            raise HudCheckUnavailable(f"The local OCR readers are not available ({exc}).") from exc
        engine = engine if engine is not None else self._ocr_engine()
        gate = float(getattr(self, "_confidence_gate", _env_float("OCR_CONFIDENCE_GATE", 0.90)))
        # Engine/model failures propagate as HudCheckUnavailable instead of being
        # swallowed as "gamertag not visible" (ocr_readers.read_text_region hides them).
        try:
            if region is not None:
                processed = crop_and_preprocess(
                    frame,
                    ROI.from_dict(region["roi"]),
                    merge_preprocess(None, region.get("preprocess")),
                )
                tokens = filter_tokens(run_ocr(engine, to_bgr_for_ocr(processed)), gate)
            else:
                tokens = filter_tokens(run_ocr(engine, to_bgr_for_ocr(frame)), gate)
        except Exception as exc:  # pragma: no cover - OCR library specific
            raise HudCheckUnavailable(f"HUD OCR read failed: {exc}") from exc
        text = (tokens_text(tokens) if tokens else "").strip()
        if not text:
            return None
        pattern = region.get("pattern") if region is not None else None
        if isinstance(pattern, str) and pattern:
            try:
                if not re.search(pattern, text):
                    return None
            except re.error:
                pass
        return text

    # -- check --------------------------------------------------------------
    def read_texts(self, hls_url: str, regions: Any = None) -> list[str]:
        frame_reader = self._frame_reader or self._capture_frames
        frames = frame_reader(hls_url, self.config.hud_frames) or []
        self.last_frame_count = len(frames)
        normalized = hud_regions_from_template(regions)
        targets: list[dict[str, Any] | None] = normalized if normalized else [None]
        texts: list[str] = []
        if self._ocr_region_reader is not None:
            for frame in frames:
                for region in targets:
                    text = self._ocr_region_reader(frame, region)
                    if isinstance(text, str) and text.strip():
                        texts.append(text.strip())
            return texts
        # Create the OCR engine up front so engine/model errors surface as
        # hud_check_unavailable even when a region template is supplied.
        engine = self._ocr_engine()
        for frame in frames:
            for region in targets:
                text = self._read_region(frame, region, engine)
                if isinstance(text, str) and text.strip():
                    texts.append(text.strip())
        return texts

    def check(self, hls_url: str, expected_gamertag: str, regions: Any = None) -> dict[str, Any]:
        expected = (expected_gamertag or "").strip()
        if not expected:
            return {
                **evaluate_hud_texts(expected, [], self.config.hud_similarity),
                "frames_checked": 0,
                "texts_read": 0,
            }
        try:
            texts = self.read_texts(hls_url, regions)
        except GatekeeperError as exc:
            return {
                "passed": False,
                "code": getattr(exc, "code", "hud_check_unavailable"),
                "message": (
                    f"{exc} The in-game gamertag '{expected}' could not be verified, so the pre-match HUD "
                    "check fails. Fix the local frame/OCR tooling, then retry."
                ),
                "expected": expected,
                "observed": None,
                "similarity": 0.0,
                "threshold": self.config.hud_similarity,
                "frames_checked": self.last_frame_count,
                "texts_read": 0,
            }
        result = evaluate_hud_texts(expected, texts, self.config.hud_similarity)
        return {**result, "frames_checked": self.last_frame_count, "texts_read": len(texts)}


# ---------------------------------------------------------------------------
# Request / response models
# ---------------------------------------------------------------------------
class PreflightRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    channel: str = Field(min_length=1, max_length=300, description="Twitch channel URL or login name")
    in_game_gamertag: str = Field(
        min_length=1,
        max_length=64,
        description="Gamertag shown in the in-game HUD (must be visible on stream)",
    )
    game_id: str | None = Field(default=None, max_length=120)
    hud_regions: list[dict[str, Any]] | None = Field(
        default=None,
        description="Optional OCR regions [{x,y,w,h}] in normalized frame coordinates (game_ocr_templates.regions)",
    )
    player_slot: Literal["player1", "player2"] | None = None
    h2h_match_id: str | None = Field(default=None, max_length=64)
    tournament_match_id: str | None = Field(default=None, max_length=120)
    tournament_id: str | None = Field(default=None, max_length=120)
    # Player lobby "Test My Stream": 5-second dry run with zero escrow impact.
    self_test: bool = False

    @model_validator(mode="after")
    def _validate_match_scope(self) -> "PreflightRequest":
        if self.tournament_match_id and not self.tournament_id:
            raise ValueError("tournament_match_id requires tournament_id")
        if self.tournament_id and not self.tournament_match_id:
            raise ValueError("tournament_id requires tournament_match_id")
        if self.h2h_match_id and self.tournament_match_id:
            raise ValueError("Set either h2h_match_id or tournament_match_id, not both")
        return self

    def match_scope(self) -> dict[str, Any]:
        return {
            "h2h_match_id": self.h2h_match_id,
            "tournament_match_id": self.tournament_match_id,
            "tournament_id": self.tournament_id,
            "player_slot": self.player_slot,
            "game_id": self.game_id,
            "in_game_gamertag": self.in_game_gamertag,
        }


TEAM_MEMBER_REQUIRED_CHECKS: tuple[str, ...] = ("live", "vod", "clips")
TEAM_CAPTAIN_REQUIRED_CHECKS: tuple[str, ...] = ("live", "vod", "clips", "quality", "hud")
TEAM_FORMAT_SIZES: dict[str, int] = {"2v2": 2, "3v3": 3, "4v4": 4}


class TeamPreflightMember(BaseModel):
    """One registered team member for the team Module A gate."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    channel: str | None = Field(default=None, max_length=300)
    in_game_gamertag: str = Field(min_length=1, max_length=64)
    player_slot: Literal["player1", "player2"]
    team_side: Literal["A", "B"]
    role: Literal["captain", "teammate"] = "teammate"
    required: bool = True
    game_id: str | None = Field(default=None, max_length=120)
    hud_regions: list[dict[str, Any]] | None = None
    self_test: bool = False


class TeamPreflightRequest(BaseModel):
    """Run Module A for every member of a 2v2 / 3v3 / 4v4 team match."""

    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    match_id: str | None = Field(default=None, max_length=120)
    format: str = Field(default="2v2", max_length=12)
    team_size: int = Field(default=2, ge=2, le=4)
    payment_mode: str | None = Field(default=None, max_length=24)
    # True: every registered teammate must pass Twitch stream, VOD and Clip checks.
    require_teammates: bool = True
    game_id: str | None = Field(default=None, max_length=120)
    h2h_match_id: str | None = Field(default=None, max_length=64)
    tournament_id: str | None = Field(default=None, max_length=120)
    tournament_match_id: str | None = Field(default=None, max_length=120)
    members: list[TeamPreflightMember] = Field(min_length=1, max_length=16)

    @model_validator(mode="after")
    def _normalize_format(self) -> "TeamPreflightRequest":
        key = str(self.format or "").strip().lower()
        if key in TEAM_FORMAT_SIZES:
            self.format = key
            self.team_size = TEAM_FORMAT_SIZES[key]
        elif key not in TEAM_FORMAT_SIZES:
            if self.team_size not in (2, 3, 4):
                raise ValueError("team_size must be 2, 3 or 4")
            self.format = f"{self.team_size}v{self.team_size}"
        if self.tournament_match_id and not self.tournament_id:
            raise ValueError("tournament_match_id requires tournament_id")
        if self.tournament_id and not self.tournament_match_id:
            raise ValueError("tournament_id requires tournament_match_id")
        if self.h2h_match_id and self.tournament_match_id:
            raise ValueError("Set either h2h_match_id or tournament_match_id, not both")
        return self


def evaluate_team_preflight(
    member_results: Sequence[dict[str, Any]],
    *,
    team_size: int = 2,
    require_teammates: bool = True,
) -> dict[str, Any]:
    """Evaluate Module A results for a whole team match.

    Every required team member must pass live, VOD and Clips. Each Team Captain
    must pass the full Module A (live, VOD, clips, quality, HUD). When
    ``require_teammates`` is true each side must register ``team_size`` members.
    """
    members: list[dict[str, Any]] = []
    failed: list[dict[str, Any]] = []
    sides: dict[str, dict[str, Any]] = {}
    for raw in member_results:
        entry = dict(raw)
        side = str(entry.get("team_side") or "A").upper()
        role = str(entry.get("role") or "teammate").lower()
        required = role == "captain" or (require_teammates and bool(entry.get("required", True)))
        checks = entry.get("checks") if isinstance(entry.get("checks"), dict) else {}
        needed = TEAM_CAPTAIN_REQUIRED_CHECKS if role == "captain" else TEAM_MEMBER_REQUIRED_CHECKS
        member_failed: list[str] = []
        member_missing: list[str] = []
        if required:
            if not entry.get("channel"):
                member_missing.extend(needed)
            else:
                for check_id in needed:
                    info = checks.get(check_id) if isinstance(checks.get(check_id), dict) else {}
                    if str(info.get("status") or "") != "pass":
                        member_failed.append(check_id)
        entry["required"] = required
        entry["failed_checks"] = member_failed
        entry["missing_checks"] = member_missing
        entry["passed"] = bool(required and not member_failed and not member_missing)
        members.append(entry)
        if required and not entry["passed"]:
            failed.append(
                {
                    "team_side": side,
                    "player_slot": entry.get("player_slot"),
                    "role": role,
                    "channel": entry.get("channel"),
                    "gamertag": entry.get("in_game_gamertag") or entry.get("gamertag"),
                    "reason": "missing_channel" if member_missing else "checks_failed",
                    "failed_checks": member_failed,
                    "missing_checks": member_missing,
                }
            )
        side_group = sides.setdefault(side, {"captain_passed": False, "captains": 0, "required_members": 0, "passed_members": 0})
        if role == "captain":
            side_group["captains"] += 1
            if required and entry["passed"]:
                side_group["captain_passed"] = True
        if required:
            side_group["required_members"] += 1
            if entry["passed"]:
                side_group["passed_members"] += 1
    for side in ("A", "B"):
        group = sides.setdefault(side, {"captain_passed": False, "captains": 0, "required_members": 0, "passed_members": 0})
        side_members = [m for m in members if str(m.get("team_side") or "A").upper() == side]
        group["registered"] = len(side_members)
        group["roster_complete"] = len(side_members) >= int(team_size) if require_teammates else group.get("captains", 0) >= 1
        if not group.get("captain_passed"):
            failed.append({"team_side": side, "role": "captain", "reason": "captain_missing_or_failed"})
        elif require_teammates and not group["roster_complete"]:
            failed.append({"team_side": side, "role": "teammate", "reason": "roster_incomplete"})
    return {
        "passed": not failed,
        "team_size": int(team_size),
        "require_teammates": bool(require_teammates),
        "members": members,
        "failed_members": failed,
        "sides": sides,
    }


class MarkerRequest(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="ignore")

    channel: str = Field(min_length=1, max_length=300, description="Twitch channel URL or login name")
    stage: Literal["start", "end"] = Field(description="Match start or match end marker")
    description: str | None = Field(default=None, max_length=140)
    duration_seconds: int | None = Field(
        default=None,
        ge=0,
        description="Optional seconds before the marker to include in the VOD highlight (end marker: match duration)",
    )
    user_access_token: str | None = Field(
        default=None,
        exclude=True,
        description="Optional broadcaster user access token override (scope channel:manage:broadcast)",
    )


# ---------------------------------------------------------------------------
# Gatekeeper service
# ---------------------------------------------------------------------------
LIVE_LABEL = "Live stream check (GET /helix/streams)"
VOD_LABEL = "VOD enabled check (GET /helix/videos?type=archive&first=1)"
CLIP_LABEL = "Clips enabled check (POST /helix/clips)"
QUALITY_LABEL = "Bitrate and resolution check (Streamlink + FFprobe)"
HUD_LABEL = "Pre-match HUD gamertag check"


class GatekeeperService:
    """Runs Module A checks and stream-marker calls; returns structured JSON results."""

    def __init__(
        self,
        config: GatekeeperConfig,
        *,
        helix: HelixClient | None = None,
        quality_probe: StreamQualityProbe | None = None,
        hud_checker: HudChecker | None = None,
    ) -> None:
        self.config = config
        if helix is None:
            token_store = None
            if config.supabase_url and config.supabase_service_role_key:
                token_store = SupabaseTwitchTokenStore(config.supabase_url, config.supabase_service_role_key)
            helix = HelixClient(
                config.twitch_client_id,
                config.twitch_client_secret,
                config.twitch_user_access_token,
                user_access_tokens=config.twitch_user_access_tokens,
                user_refresh_tokens=config.twitch_user_refresh_tokens,
                refresh_token=config.twitch_refresh_token,
                token_store=token_store,
            )
        self.helix = helix
        self.quality_probe = quality_probe or StreamQualityProbe(config)
        self.hud = hud_checker or HudChecker(config)

    # -- health -------------------------------------------------------------
    def health(self) -> dict[str, Any]:
        def available(binary: str) -> bool:
            return bool(shutil.which(binary) or Path(binary).exists())

        return {
            "status": "ok",
            "service": "gatekeeper",
            "module": "A",
            "helix_configured": bool(self.helix.client_id and self.helix.client_secret),
            "user_token_configured": bool(self.helix.user_access_token or getattr(self.helix, "user_access_tokens", {})),
            "marker_token_channels": sorted(getattr(self.helix, "user_access_tokens", {}).keys()),
            "token_refresh_configured": bool(
                getattr(self.helix, "refresh_token", None) or getattr(self.helix, "user_refresh_tokens", {})
            ),
            "rate_limit_queue": getattr(getattr(self.helix, "rate_queue", None), "snapshot", lambda: {})(),
            "app_token_cached": bool(getattr(self.helix, "_app_token", None)),
            "app_token_refreshes": int(getattr(self.helix, "app_token_refreshes", 0) or 0),
            "streamlink_available": available(self.config.streamlink_bin),
            "ffprobe_available": available(self.config.ffprobe_bin),
            "ffmpeg_available": available(self.config.ffmpeg_bin),
            "allowed_qualities": list(ALLOWED_QUALITY_TIERS),
            "min_bitrate_kbps": self.config.thresholds(),
            "vod_tolerance_seconds": self.config.vod_tolerance_seconds,
            "hud_similarity_threshold": self.config.hud_similarity,
            "sample_seconds": self.config.sample_seconds,
            "endpoints": {
                "preflight": "POST /gatekeeper/preflight",
                "self_test": "POST /gatekeeper/self-test",
                "self_test_alias": "POST /gatekeeper/test",
                "markers": "POST /gatekeeper/markers",
            },
        }

    # -- player self-test ---------------------------------------------------
    def self_test(self, request: PreflightRequest) -> dict[str, Any]:
        """5-second dry run of Module A with zero escrow impact.

        Uses a 5-second FFprobe sample and returns a green/red readiness checklist
        for bitrate/resolution (720p30 / 720p60 / 1080p60), VODs, Clips and HUD
        gamertag OCR.  It never touches wallets, escrow, settlements or brackets.
        """
        config5 = replace(self.config, sample_seconds=5.0)
        probe = self.quality_probe
        service = self
        if type(self.quality_probe) is StreamQualityProbe:
            probe = StreamQualityProbe(config5)
            service = GatekeeperService(config5, helix=self.helix, quality_probe=probe, hud_checker=self.hud)
        payload = request.model_copy(update={"self_test": True})
        result = service.preflight(payload)
        checks_by_id = {str(check.get("id")): check for check in result.get("checks", []) if isinstance(check, dict)}
        readiness_labels = (
            ("live", "Stream is live on Twitch"),
            ("quality", "Bitrate & resolution (720p30 / 720p60 / 1080p60)"),
            ("vod", "VODs enabled (Store past broadcasts)"),
            ("clips", "Clips enabled"),
            ("hud", "Gamertag OCR readability"),
        )
        readiness = []
        for check_id, label in readiness_labels:
            check = checks_by_id.get(check_id)
            status = str((check or {}).get("status") or "skipped")
            readiness.append(
                {
                    "id": check_id,
                    "label": label,
                    "ready": status == "pass",
                    "status": status,
                    "code": (check or {}).get("code"),
                    "message": (check or {}).get("message"),
                    "data": (check or {}).get("data") or {},
                }
            )
        result.update(
            {
                "dry_run": True,
                "self_test": True,
                "sample_seconds": 5.0,
                "escrow_impact": "none",
                "readiness": readiness,
                "ready_count": sum(1 for item in readiness if item["ready"]),
                "total_count": len(readiness),
            }
        )
        return result

    # -- preflight ----------------------------------------------------------
    def preflight(self, request: PreflightRequest) -> dict[str, Any]:
        checked_at = utc_now_iso()
        channel = extract_channel(request.channel)
        requirements = {
            "allowed_qualities": list(ALLOWED_QUALITY_TIERS),
            "min_bitrate_kbps": self.config.thresholds(),
            "vod_tolerance_seconds": self.config.vod_tolerance_seconds,
            "hud_similarity_threshold": self.config.hud_similarity,
            "sample_seconds": self.config.sample_seconds,
        }
        scope = request.match_scope()
        if not channel:
            checks = [
                _check(
                    "live",
                    LIVE_LABEL,
                    "fail",
                    "invalid_channel",
                    "Enter a valid Twitch channel URL or login name (https://www.twitch.tv/<channel>).",
                )
            ]
            return self._preflight_result(checked_at, None, None, None, checks, requirements, scope)

        checks: list[dict[str, Any]] = []
        user: dict[str, Any] | None = None
        stream_info: dict[str, Any] | None = None
        hls_url: str | None = None

        # 0) Refresh an expired user OAuth token through refresh_token before
        #    running Module A checks (best effort; failures appear in the result).
        prepare = getattr(self.helix, "prepare_user_token", None)
        if callable(prepare):
            try:
                token_refresh = prepare(channel)
            except Exception as exc:  # never block the checks on a token refresh
                token_refresh = {"login": channel.lower(), "refreshed": False, "error": str(exc)}
            if isinstance(token_refresh, dict):
                scope["token_refresh"] = token_refresh

        # 1) Live check ------------------------------------------------------
        try:
            raw_user = self.helix.get_user(channel)
        except HelixError as exc:
            checks.append(_check("live", LIVE_LABEL, "fail", exc.code, str(exc)))
            raw_user = None
            user_failed = True
        else:
            user_failed = False
        if user_failed:
            self._skip_remaining(checks, "live check failed")
            return self._preflight_result(checked_at, channel, None, None, checks, requirements, scope)

        if not raw_user:
            checks.append(
                _check(
                    "live",
                    LIVE_LABEL,
                    "fail",
                    "user_not_found",
                    f"No Twitch user found for '{channel}'. Check the channel name and retry.",
                )
            )
            self._skip_remaining(checks, "Twitch user not found")
            return self._preflight_result(checked_at, channel, None, None, checks, requirements, scope)

        user = {
            "user_id": raw_user.get("id"),
            "login": raw_user.get("login") or channel.lower(),
            "display_name": raw_user.get("display_name"),
            "broadcaster_type": raw_user.get("broadcaster_type"),
            "profile_image_url": raw_user.get("profile_image_url"),
        }
        user_id = user["user_id"]
        if not isinstance(user_id, str) or not user_id:
            checks.append(
                _check("live", LIVE_LABEL, "fail", "user_not_found", f"Twitch returned no user id for '{channel}'.")
            )
            self._skip_remaining(checks, "Twitch user id missing")
            return self._preflight_result(checked_at, channel, user, None, checks, requirements, scope)

        try:
            raw_stream = self.helix.get_stream(channel)
        except HelixError as exc:
            checks.append(_check("live", LIVE_LABEL, "fail", exc.code, str(exc)))
            self._skip_remaining(checks, "live check failed")
            return self._preflight_result(checked_at, channel, user, None, checks, requirements, scope)

        stream_type = str(raw_stream.get("type") or "").lower() if isinstance(raw_stream, dict) else ""
        if not raw_stream or stream_type != "live":
            checks.append(
                _check(
                    "live",
                    LIVE_LABEL,
                    "fail",
                    "stream_offline",
                    f"Channel '{channel}' is not live on Twitch (type={stream_type or 'offline'}). "
                    "Go live, wait for the stream to appear, then run the preflight again.",
                    {"type": stream_type or "offline"},
                )
            )
            self._skip_remaining(checks, "stream is not live")
            return self._preflight_result(checked_at, channel, user, None, checks, requirements, scope)

        started_at = raw_stream.get("started_at")
        stream_info = {
            "stream_id": raw_stream.get("id"),
            "type": "live",
            "started_at": started_at,
            "title": raw_stream.get("title"),
            "game_name": raw_stream.get("game_name"),
            "game_id": raw_stream.get("game_id"),
            "language": raw_stream.get("language"),
            "viewer_count": raw_stream.get("viewer_count"),
            "user_id": user_id,
            "user_login": raw_stream.get("user_login") or user["login"],
            "user_name": raw_stream.get("user_name"),
        }
        checks.append(
            _check(
                "live",
                LIVE_LABEL,
                "pass",
                "ok",
                f"Channel '{channel}' is live (stream started at {started_at or 'unknown'}).",
                stream_info,
            )
        )

        # 2) VOD enabled check ----------------------------------------------
        try:
            vod = self.helix.get_latest_archive_vod(user_id)
            verdict = evaluate_vod(vod, started_at, self.config.vod_tolerance_seconds)
            checks.append(
                _check(
                    "vod",
                    VOD_LABEL,
                    "pass" if verdict["passed"] else "fail",
                    verdict["code"],
                    verdict["message"],
                    verdict["data"],
                )
            )
        except HelixError as exc:
            checks.append(_check("vod", VOD_LABEL, "fail", exc.code, str(exc)))

        # 3) Clips enabled check --------------------------------------------
        try:
            clip = self.helix.create_clip(user_id)
            checks.append(
                _check(
                    "clips",
                    CLIP_LABEL,
                    "pass",
                    "ok",
                    f"Verification clip accepted (HTTP {clip.get('status_code', 202)}). Clip URL saved.",
                    clip,
                )
            )
        except HelixError as exc:
            checks.append(_check("clips", CLIP_LABEL, "fail", exc.code, str(exc)))
        except GatekeeperError as exc:
            checks.append(_check("clips", CLIP_LABEL, "fail", exc.code, str(exc)))

        # 4) Bitrate and resolution check -----------------------------------
        channel_url = f"https://www.twitch.tv/{user['login']}"
        try:
            qualities = self.quality_probe.list_qualities(channel_url)
            quality_key, tier = self.quality_probe.choose_quality(qualities)
            hls_url = self.quality_probe.resolve_hls_url(channel_url, quality_key)
            sample = self.quality_probe.sample(hls_url)
            verdict = evaluate_quality_sample(sample, self.config.thresholds())
            data = {
                "available_qualities": sorted(qualities),
                "streamlink_quality": quality_key,
                "expected_tier": tier,
                "sample": sample,
                **{key: verdict[key] for key in ("tier", "required_kbps", "measured_kbps", "width", "height", "fps", "sample_seconds")},
            }
            checks.append(
                _check(
                    "quality",
                    QUALITY_LABEL,
                    "pass" if verdict["passed"] else "fail",
                    verdict["code"],
                    verdict["message"],
                    data,
                )
            )
        except GatekeeperError as exc:
            checks.append(_check("quality", QUALITY_LABEL, "fail", exc.code, str(exc)))

        # 5) Pre-match HUD gamertag check -----------------------------------
        if hls_url is None:
            checks.append(
                _check(
                    "hud",
                    HUD_LABEL,
                    "skipped",
                    "no_hls_url",
                    "The HUD check needs an HLS stream URL, but Streamlink did not resolve an allowed quality.",
                )
            )
        else:
            try:
                hud = self.hud.check(hls_url, request.in_game_gamertag, request.hud_regions)
            except GatekeeperError as exc:  # defensive: HudChecker returns failures instead of raising
                hud = {
                    "passed": False,
                    "code": exc.code,
                    "message": str(exc),
                    "expected": request.in_game_gamertag,
                    "observed": None,
                    "similarity": 0.0,
                    "threshold": self.config.hud_similarity,
                }
            data = {
                key: hud.get(key)
                for key in ("expected", "observed", "similarity", "threshold", "frames_checked", "texts_read")
            }
            checks.append(
                _check(
                    "hud",
                    HUD_LABEL,
                    "pass" if hud.get("passed") else "fail",
                    str(hud.get("code") or ("ok" if hud.get("passed") else "hud_check_failed")),
                    str(hud.get("message") or ""),
                    data,
                )
            )

        return self._preflight_result(checked_at, channel, user, stream_info, checks, requirements, scope)

    def _skip_remaining(self, checks: list[dict[str, Any]], reason: str) -> None:
        existing = {check["id"] for check in checks}
        for check_id, label in (
            ("vod", VOD_LABEL),
            ("clips", CLIP_LABEL),
            ("quality", QUALITY_LABEL),
            ("hud", HUD_LABEL),
        ):
            if check_id not in existing:
                checks.append(_check(check_id, label, "skipped", "not_run", f"Not checked: {reason}."))

    def _preflight_result(
        self,
        checked_at: str,
        channel: str | None,
        user: dict[str, Any] | None,
        stream_info: dict[str, Any] | None,
        checks: list[dict[str, Any]],
        requirements: dict[str, Any],
        scope: dict[str, Any],
    ) -> dict[str, Any]:
        failed = [check["id"] for check in checks if check["status"] == "fail"]
        skipped = [check["id"] for check in checks if check["status"] == "skipped"]
        expected_ids = {"live", "vod", "clips", "quality", "hud"}
        passed = not failed and not skipped and {check["id"] for check in checks} == expected_ids
        return {
            "event": "gatekeeper.preflight",
            "passed": passed,
            "checked_at": checked_at,
            "channel": channel,
            "channel_url": f"https://www.twitch.tv/{channel}" if channel else None,
            "user": user,
            "stream": stream_info,
            "checks": checks,
            "failed_checks": failed,
            "skipped_checks": skipped,
            "requirements": requirements,
            "match": scope,
        }

    # -- team preflight ----------------------------------------------------
    def team_preflight(self, request: TeamPreflightRequest) -> dict[str, Any]:
        """Require the Team Captain and registered teammates to pass Module A."""
        checked_at = utc_now_iso()
        member_results: list[dict[str, Any]] = []
        for member in request.members:
            channel = extract_channel(member.channel) if member.channel else None
            entry: dict[str, Any] = {
                "team_side": member.team_side,
                "player_slot": member.player_slot,
                "role": member.role,
                "required": bool(member.required),
                "channel": channel,
                "in_game_gamertag": member.in_game_gamertag,
                "checks": {},
                "preflight_passed": False,
            }
            if channel:
                single = PreflightRequest(
                    channel=member.channel or channel,
                    in_game_gamertag=member.in_game_gamertag,
                    game_id=member.game_id or request.game_id,
                    hud_regions=member.hud_regions,
                    player_slot=member.player_slot,
                    h2h_match_id=request.h2h_match_id,
                    tournament_id=request.tournament_id,
                    tournament_match_id=request.tournament_match_id,
                    self_test=member.self_test,
                )
                outcome = self.preflight(single)
                checks: dict[str, dict[str, Any]] = {}
                for check in outcome.get("checks") or []:
                    if isinstance(check, dict) and check.get("id"):
                        checks[str(check["id"])] = {
                            "status": check.get("status"),
                            "code": check.get("code"),
                            "message": check.get("message"),
                        }
                entry["checks"] = checks
                entry["preflight_passed"] = bool(outcome.get("passed"))
                entry["failed_checks"] = list(outcome.get("failed_checks") or [])
                entry["skipped_checks"] = list(outcome.get("skipped_checks") or [])
                entry["stream"] = outcome.get("stream")
                entry["user"] = outcome.get("user")
            member_results.append(entry)
        evaluation = evaluate_team_preflight(
            member_results,
            team_size=request.team_size,
            require_teammates=request.require_teammates,
        )
        return {
            "event": "gatekeeper.team_preflight",
            "passed": bool(evaluation["passed"]),
            "checked_at": checked_at,
            "match_id": request.match_id or request.h2h_match_id or request.tournament_match_id,
            "format": request.format,
            "team_size": request.team_size,
            "payment_mode": request.payment_mode,
            "require_teammates": request.require_teammates,
            "rules": {
                "captain_checks": list(TEAM_CAPTAIN_REQUIRED_CHECKS),
                "teammate_checks": list(TEAM_MEMBER_REQUIRED_CHECKS),
                "captain_required": True,
                "teammates_required": bool(request.require_teammates),
            },
            **evaluation,
        }

    # -- stream markers -----------------------------------------------------
    def _marker_token(self, channel: str) -> str | None:
        """Marker token for this channel: per-channel token first, then the default env token."""
        resolver = getattr(self.helix, "token_for_channel", None)
        if callable(resolver):
            return resolver(channel)
        return getattr(self.helix, "user_access_token", None)

    def markers(self, request: MarkerRequest) -> dict[str, Any]:
        checked_at = utc_now_iso()
        channel = extract_channel(request.channel)
        base: dict[str, Any] = {
            "event": "gatekeeper.markers",
            "passed": False,
            "checked_at": checked_at,
            "channel": channel,
            "stage": request.stage,
            "marker": None,
        }
        if not channel:
            return {
                **base,
                "code": "invalid_channel",
                "message": "Enter a valid Twitch channel URL or login name (https://www.twitch.tv/<channel>).",
            }
        description = (request.description or "").strip() or f"VANTA match {request.stage} marker"
        try:
            user = self.helix.get_user(channel)
        except HelixError as exc:
            return {**base, "code": exc.code, "message": str(exc)}
        if not user or not user.get("id"):
            return {
                **base,
                "code": "user_not_found",
                "message": f"No Twitch user found for '{channel}'. Check the channel name and retry.",
            }
        try:
            marker_kwargs: dict[str, Any] = {
                "user_access_token": request.user_access_token or self._marker_token(channel),
            }
            try:
                if "login" in inspect.signature(self.helix.create_stream_marker).parameters:
                    marker_kwargs["login"] = channel
            except (TypeError, ValueError):
                pass
            marker = self.helix.create_stream_marker(
                str(user["id"]),
                description,
                request.duration_seconds,
                **marker_kwargs,
            )
        except HelixError as exc:
            message = str(exc)
            if exc.code == "marker_failed":
                message = (
                    f"Twitch could not create the {request.stage} marker: {exc.detail}. "
                    "The channel must be live and the user token needs the channel:manage:broadcast scope."
                )
            return {
                **base,
                "user": {"user_id": user.get("id"), "login": user.get("login")},
                "code": exc.code,
                "message": message,
            }
        return {
            **base,
            "passed": True,
            "code": "ok",
            "message": f"Twitch stream marker created for the match {request.stage}: {description}.",
            "user": {"user_id": user.get("id"), "login": user.get("login")},
            "marker": marker,
            "vod_review_hint": (
                "Use the marker's created_at / position_seconds to jump to this moment in the archive VOD "
                "for instant review."
            ),
        }


# ---------------------------------------------------------------------------
# FastAPI router
# ---------------------------------------------------------------------------
router = APIRouter(prefix="/gatekeeper", tags=["gatekeeper"])
_service_lock = threading.Lock()
_service_singleton: GatekeeperService | None = None


def get_gatekeeper_service() -> GatekeeperService:
    """Lazy singleton configured from the environment (tests can override the dependency)."""
    global _service_singleton
    with _service_lock:
        if _service_singleton is None:
            _service_singleton = GatekeeperService(GatekeeperConfig.from_env())
        return _service_singleton


def reset_gatekeeper_service() -> None:
    """Drop the cached service so the next call re-reads the environment (tests)."""
    global _service_singleton
    with _service_lock:
        _service_singleton = None


@router.get("/health")
def gatekeeper_health(service: GatekeeperService = Depends(get_gatekeeper_service)) -> dict[str, Any]:
    """Report gatekeeper configuration and local tool availability (no secrets)."""
    return service.health()


@router.post("/preflight")
def gatekeeper_preflight(
    payload: PreflightRequest,
    service: GatekeeperService = Depends(get_gatekeeper_service),
) -> dict[str, Any]:
    """Run the Module A pre-match checks: live, VOD, clips, bitrate/resolution, HUD gamertag."""
    return service.preflight(payload)


@router.post("/team-preflight")
def gatekeeper_team_preflight(
    payload: TeamPreflightRequest,
    service: GatekeeperService = Depends(get_gatekeeper_service),
) -> dict[str, Any]:
    """Run Module A for every member of a 2v2/3v3/4v4 team match (captain required)."""
    return service.team_preflight(payload)


@router.post("/self-test")
@router.post("/test")
def gatekeeper_self_test(
    payload: PreflightRequest,
    service: GatekeeperService = Depends(get_gatekeeper_service),
) -> dict[str, Any]:
    """Player "Test My Stream": 5-second dry run of Module A, zero escrow impact."""
    return service.self_test(payload)


@router.post("/markers")
def gatekeeper_markers(
    payload: MarkerRequest,
    service: GatekeeperService = Depends(get_gatekeeper_service),
) -> dict[str, Any]:
    """Create a Twitch stream marker at match start or match end."""
    return service.markers(payload)
