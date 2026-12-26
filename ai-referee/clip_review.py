"""AI Clip Review -- one pasted Twitch clip / YouTube link, one verdict.

The owner submits ONE recorded clip (Twitch clip, Twitch VOD or YouTube video /
Short) or uploads one video file. Two readers can do the review:

  * Free local OCR reader (default, no API key): OpenCV frames + the project's
    local OCR readers (ocr_readers.py) with the templates in games_config.json.
    Reads Warzone kills, end-screen placement, contract banners and the final
    scoreboard, plus Fortnite, Rainbow Six Siege and NBA 2K templates. Start and
    stop times pick one game part; a Twitch live channel link uses its current VOD.
  * Gemini AI (optional second reader, needs GEMINI_API_KEY): native video
    understanding with a strict extraction prompt; handles any game, MLB The
    Show, long VODs and YouTube links without a download.

Endpoints (mounted by main.py on the AI referee service, and also runnable alone
with ``uvicorn clip_review:app --port 8000``; every endpoint requires the
X-VANTA-WORKER-SECRET header matching AI_WORKER_SECRET):

  GET  /clip-review/health     service + configuration state for the Owner panel
  POST /clip-review            {"url", "game_hint"?, "player_hint"?, "engine"?, "start_seconds"?, "end_seconds"?}
  POST /clip-review/upload     raw video bytes + X-Clip-Filename / -Game-Hint / -Player-Hint / -Engine / -Start-Seconds / -End-Seconds

Environment:
  GEMINI_API_KEY (or GOOGLE_API_KEY)     optional; needed only for Gemini reviews
  GEMINI_MODEL                           default gemini-3.8-flash
  GEMINI_API_BASE                        default https://generativelanguage.googleapis.com
  CLIP_REVIEW_OCR_ENABLED                default 1 (set 0 to turn the local reader off)
  CLIP_REVIEW_OCR_BACKEND                default easyocr (also OCR_BACKEND)
  CLIP_REVIEW_OCR_LANGUAGES              default en (also OCR_LANGUAGES)
  CLIP_REVIEW_OCR_GPU                    default auto: CUDA when torch.cuda.is_available(), else CPU (also OCR_GPU)
  CLIP_REVIEW_OCR_SAMPLE_FPS             default 2.0 frames per second read from the clip
  CLIP_REVIEW_OCR_MAX_SECONDS            default 120 (free local reader reads at most this much at a time;
                                          start/end times pick one game part, and a longer part is read from its end)
  CLIP_REVIEW_OCR_STABLE_FRAMES          default 2 (consecutive equal reads to accept a value)
  GAMES_CONFIG_PATH                      optional path to games_config.json
  CLIP_REVIEW_UPLOAD_LIMIT_MB            default 200
  CLIP_REVIEW_MAX_TWITCH_SECONDS         default 1200 (Twitch VOD length cap; clips are ~60s)
  CLIP_REVIEW_TIMEOUT_SECONDS            default 240 (Gemini wait per request)
  CLIP_REVIEW_DOWNLOAD_TIMEOUT_SECONDS   default 180
  YTDLP_BIN                              optional explicit yt-dlp binary (default: python -m yt_dlp)
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, NoReturn
from urllib.parse import parse_qs, unquote, urlparse

import httpx
from fastapi import APIRouter, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

import clip_ocr

logger = logging.getLogger("ai_referee.clip_review")

DEFAULT_MODEL = "gemini-3.8-flash"
DEFAULT_API_BASE = "https://generativelanguage.googleapis.com"
CLIP_ENGINES = ("auto", "ocr", "gemini")

_OCR_GAME_REQUIRED_MESSAGE = (
    "Pick a game in the GAME list for the free local reader, for example Warzone, MLB The Show, NBA 2K, "
    "Mario Kart or Tekken. You can also connect a Gemini key to read other games."
)


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------
class ClipError(Exception):
    """User-facing clip review failure (mapped to {"detail": {error, message}})."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


def _http_error(exc: ClipError) -> NoReturn:
    raise HTTPException(status_code=exc.status_code, detail={"error": exc.code, "message": exc.message})


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------
def _env_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = int(float(raw))
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


def _env_float(name: str, default: float, minimum: float, maximum: float) -> float:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return max(minimum, min(maximum, value))


def _env_bool(name: str, default: bool) -> bool:
    raw = (os.environ.get(name) or "").strip().lower()
    if not raw:
        return default
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"0", "false", "no", "off"}:
        return False
    return default


def _parse_optional_bool(raw: str | None) -> bool | None:
    """Tri-state bool: empty/auto -> None (automatic CUDA detection)."""
    value = (raw or "").strip().lower()
    if not value or value in {"auto", "detect", "cuda", "gpu"}:
        return None
    if value in {"1", "true", "yes", "on"}:
        return True
    if value in {"0", "false", "no", "off", "cpu"}:
        return False
    return None


def _load_service_dotenv() -> None:
    """Load ai-referee/.env without overriding real environment variables.

    main:app loads .env through config.Settings; the standalone `uvicorn clip_review:app`
    entrypoint needs this too, so adding GEMINI_API_KEY to ai-referee/.env works for both.
    """
    try:
        from config import load_dotenv
    except Exception:
        return
    try:
        load_dotenv()
    except Exception:
        logger.warning("could not read ai-referee/.env", exc_info=True)


@dataclass(frozen=True)
class ClipSettings:
    """Clip review configuration, read from the environment on each request."""

    api_key: str | None = None
    model: str = DEFAULT_MODEL
    api_base: str = DEFAULT_API_BASE
    upload_limit_mb: int = 200
    max_twitch_seconds: int = 1200
    timeout_seconds: float = 240.0
    download_timeout_seconds: float = 180.0
    ytdlp_bin: str | None = None
    ytdlp_cookies_file: str | None = None
    ytdlp_proxy: str | None = None
    ocr_enabled: bool = True
    ocr_backend: str = "easyocr"
    ocr_languages: str = "en"
    ocr_gpu: bool | None = None
    ocr_sample_fps: float = 2.0
    ocr_max_seconds: float = 120.0
    ocr_stable_frames: int = 2
    games_config_path: str | None = None

    @classmethod
    def from_env(cls) -> "ClipSettings":
        _load_service_dotenv()
        api_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip() or None
        model = (os.environ.get("GEMINI_MODEL") or DEFAULT_MODEL).strip() or DEFAULT_MODEL
        model = model[len("models/") :] if model.startswith("models/") else model
        api_base = (os.environ.get("GEMINI_API_BASE") or DEFAULT_API_BASE).strip().rstrip("/") or DEFAULT_API_BASE
        clip_gpu_raw = os.environ.get("CLIP_REVIEW_OCR_GPU")
        ocr_gpu = (
            _parse_optional_bool(clip_gpu_raw)
            if clip_gpu_raw is not None and clip_gpu_raw.strip()
            else _parse_optional_bool(os.environ.get("OCR_GPU"))
        )
        return cls(
            api_key=api_key,
            model=model,
            api_base=api_base,
            upload_limit_mb=_env_int("CLIP_REVIEW_UPLOAD_LIMIT_MB", 200, 1, 2000),
            max_twitch_seconds=_env_int("CLIP_REVIEW_MAX_TWITCH_SECONDS", 1200, 5, 10800),
            timeout_seconds=_env_float("CLIP_REVIEW_TIMEOUT_SECONDS", 240.0, 10.0, 900.0),
            download_timeout_seconds=_env_float("CLIP_REVIEW_DOWNLOAD_TIMEOUT_SECONDS", 180.0, 10.0, 900.0),
            ytdlp_bin=(os.environ.get("YTDLP_BIN") or "").strip() or None,
            ytdlp_cookies_file=(os.environ.get("YTDLP_COOKIES_FILE") or "").strip() or None,
            ytdlp_proxy=(os.environ.get("YTDLP_PROXY") or "").strip() or None,
            ocr_enabled=_env_bool("CLIP_REVIEW_OCR_ENABLED", True),
            ocr_backend=(os.environ.get("CLIP_REVIEW_OCR_BACKEND") or os.environ.get("OCR_BACKEND") or "easyocr").strip().lower()
            or "easyocr",
            ocr_languages=(os.environ.get("CLIP_REVIEW_OCR_LANGUAGES") or os.environ.get("OCR_LANGUAGES") or "en").strip() or "en",
            ocr_gpu=ocr_gpu,
            ocr_sample_fps=_env_float("CLIP_REVIEW_OCR_SAMPLE_FPS", 2.0, 0.5, 6.0),
            ocr_max_seconds=_env_float("CLIP_REVIEW_OCR_MAX_SECONDS", 120.0, 5.0, 600.0),
            ocr_stable_frames=_env_int("CLIP_REVIEW_OCR_STABLE_FRAMES", 2, 1, 6),
            games_config_path=(os.environ.get("GAMES_CONFIG_PATH") or "").strip() or None,
        )


# ---------------------------------------------------------------------------
# Local OCR reader helpers (availability + config; heavy imports stay lazy)
# ---------------------------------------------------------------------------
def _ocr_config(settings: ClipSettings) -> dict[str, Any]:
    try:
        return clip_ocr.load_games_config(settings.games_config_path)
    except Exception:
        logger.warning("could not read the games config for local OCR", exc_info=True)
        return {}


def _ocr_status(settings: ClipSettings) -> dict[str, Any]:
    if not settings.ocr_enabled:
        return {"ready": False, "backend": settings.ocr_backend, "missing": [], "enabled": False}
    try:
        status = clip_ocr.ocr_status(settings.ocr_backend)
    except Exception:
        return {"ready": False, "backend": settings.ocr_backend, "missing": [], "enabled": True}
    return {**status, "enabled": True}


def _ocr_game_list_text(config: dict[str, Any]) -> str:
    labels = [item["label"] for item in clip_ocr.ocr_games(config)]
    return ", ".join(labels) if labels else "Warzone, MLB The Show, NBA 2K, Mario Kart, Tekken"


def _ocr_game_not_supported_message(config: dict[str, Any]) -> str:
    return (
        "The free local reader has no template for this game. "
        f"Supported games: {_ocr_game_list_text(config)}. Connect a Gemini key to read other games."
    )


# ---------------------------------------------------------------------------
# Clip source parsing (YouTube links, Twitch clips / VODs)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class ClipSource:
    kind: str  # youtube | twitch_clip | twitch_vod | twitch_live
    url: str
    youtube_id: str | None = None
    clip_slug: str | None = None
    video_id: str | None = None
    channel: str | None = None


_YOUTUBE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_TWITCH_CLIP_SLUG_RE = re.compile(r"^[A-Za-z0-9_-]{3,100}$")
_TWITCH_VIDEO_ID_RE = re.compile(r"^\d{5,}$")
_TWITCH_CHANNEL_RE = re.compile(r"^[A-Za-z0-9_]{2,25}$")
_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "youtu.be",
}
_TWITCH_HOSTS = {"twitch.tv", "www.twitch.tv", "m.twitch.tv", "go.twitch.tv", "clips.twitch.tv", "player.twitch.tv"}
_TWITCH_RESERVED_PATHS = {
    "directory",
    "downloads",
    "settings",
    "inventory",
    "wallet",
    "turbo",
    "subscriptions",
    "search",
    "p",
    "products",
    "jobs",
    "team",
    "store",
    "prime",
    "drops",
    "following",
    "friends",
    "messages",
    "notifications",
    "channel",
    "video",
    "videos",
    "v",
    "clip",
    "clips",
    "popout",
    "moderator",
    "dashboard",
    "security",
    "legal",
    "policies",
    "about",
}

_YOUTUBE_NO_VIDEO = "That YouTube link has no single video in it. Paste a YouTube video or Short link."
_TWITCH_LIVE_MSG = (
    "That is a live Twitch channel. Give a start time and a stop time from the start of the stream to review "
    "one game (for example 2:15:00 to 2:30:00), or paste the channel's VOD link (twitch.tv/videos/...)."
)
_TWITCH_LIVE_NEEDS_LOCAL_MSG = (
    "Twitch live channel links work with the free local reader, not Gemini AI. Pick the free local reader and a "
    "game, or paste a finished VOD link (twitch.tv/videos/...)."
)
_TWITCH_TIME_REQUIRED_MESSAGE = (
    "For a Twitch live stream, give a start time and a stop time from the start of the stream to review one game "
    "(for example 2:15:00 to 2:30:00). The stream must be live now and have a public VOD."
)


def _split_link(raw: str) -> tuple[str, list[str], dict[str, list[str]]]:
    candidate = raw.strip()
    if not re.match(r"^[a-z][a-z0-9+.-]*://", candidate, re.I):
        candidate = f"https://{candidate}"
    try:
        parsed = urlparse(candidate)
        host = (parsed.hostname or "").lower()
    except ValueError as exc:
        raise ClipError(422, "INVALID_CLIP_URL", "That does not look like a valid link.") from exc
    if parsed.scheme not in ("http", "https"):
        raise ClipError(422, "INVALID_CLIP_URL", "Paste an https:// Twitch clip or YouTube link.")
    segments = [unquote(part) for part in parsed.path.split("/") if part]
    return host, segments, parse_qs(parsed.query)


def parse_clip_url(raw: str) -> ClipSource:
    """Parse one pasted link into a supported clip source, or raise ClipError."""
    text = (raw or "").strip()
    if not text:
        raise ClipError(422, "CLIP_URL_REQUIRED", "Paste a Twitch clip link or a YouTube link.")
    if len(text) > 2048:
        raise ClipError(422, "INVALID_CLIP_URL", "That link is too long. Paste the clip link only.")
    if _TWITCH_VIDEO_ID_RE.match(text):
        # Raw numeric Twitch VOD / highlight ID (pasted without a URL), same as the panel hint.
        return ClipSource(kind="twitch_vod", url=f"https://www.twitch.tv/videos/{text}", video_id=text)
    if (
        "/" not in text
        and "." not in text
        and ":" not in text
        and _TWITCH_CHANNEL_RE.match(text)
        and text.lower() not in _TWITCH_RESERVED_PATHS
    ):
        # Raw channel name (pasted without https://twitch.tv/), same as the panel hint.
        channel = text.lower()
        return ClipSource(kind="twitch_live", url=f"https://www.twitch.tv/{channel}", channel=channel)
    host, segments, query = _split_link(text)

    if host in _YOUTUBE_HOSTS:
        video_id: str | None = None
        if host == "youtu.be":
            if segments and _YOUTUBE_ID_RE.match(segments[0]):
                video_id = segments[0]
        else:
            first = segments[0].lower() if segments else ""
            if first == "watch":
                candidate = (query.get("v") or [""])[0]
                if _YOUTUBE_ID_RE.match(candidate):
                    video_id = candidate
            elif first in ("shorts", "live", "embed", "v", "video") and len(segments) > 1:
                if _YOUTUBE_ID_RE.match(segments[1]):
                    video_id = segments[1]
        if not video_id:
            raise ClipError(422, "INVALID_CLIP_URL", _YOUTUBE_NO_VIDEO)
        return ClipSource(kind="youtube", url=f"https://www.youtube.com/watch?v={video_id}", youtube_id=video_id)

    if host in _TWITCH_HOSTS:
        if host == "clips.twitch.tv":
            slug = segments[0] if segments else ""
            if slug.lower() == "embed":
                # clips.twitch.tv/embed?clip=<slug>&parent=<host> (Twitch clip embed URL)
                embedded = (query.get("clip") or [""])[0]
                if _TWITCH_CLIP_SLUG_RE.match(embedded):
                    return ClipSource(kind="twitch_clip", url=f"https://clips.twitch.tv/{embedded}", clip_slug=embedded)
                raise ClipError(422, "INVALID_CLIP_URL", "That Twitch clip embed link has no clip name in it.")
            if _TWITCH_CLIP_SLUG_RE.match(slug):
                return ClipSource(kind="twitch_clip", url=f"https://clips.twitch.tv/{slug}", clip_slug=slug)
            raise ClipError(422, "INVALID_CLIP_URL", "That Twitch clip link has no clip name in it.")
        if host == "player.twitch.tv":
            clip = (query.get("clip") or [""])[0]
            if _TWITCH_CLIP_SLUG_RE.match(clip):
                return ClipSource(kind="twitch_clip", url=f"https://clips.twitch.tv/{clip}", clip_slug=clip)
            video = (query.get("video") or [""])[0]
            if _TWITCH_VIDEO_ID_RE.match(video):
                return ClipSource(kind="twitch_vod", url=f"https://www.twitch.tv/videos/{video}", video_id=video)
            channel = (query.get("channel") or [""])[0].strip().lower()
            if _TWITCH_CHANNEL_RE.match(channel) and channel not in _TWITCH_RESERVED_PATHS:
                return ClipSource(kind="twitch_live", url=f"https://www.twitch.tv/{channel}", channel=channel)
            raise ClipError(422, "INVALID_CLIP_URL", "That Twitch player link has no clip, VOD or channel in it.")
        lowered = [segment.lower() for segment in segments]
        if lowered and lowered[0] in ("videos", "video", "v") and len(segments) > 1:
            if _TWITCH_VIDEO_ID_RE.match(segments[1]):
                return ClipSource(kind="twitch_vod", url=f"https://www.twitch.tv/videos/{segments[1]}", video_id=segments[1])
        if len(lowered) > 2 and lowered[1] in ("videos", "video", "v") and _TWITCH_VIDEO_ID_RE.match(segments[2]):
            return ClipSource(kind="twitch_vod", url=f"https://www.twitch.tv/videos/{segments[2]}", video_id=segments[2])
        if len(segments) > 2 and lowered[1] == "clip" and _TWITCH_CLIP_SLUG_RE.match(segments[2]):
            return ClipSource(kind="twitch_clip", url=f"https://clips.twitch.tv/{segments[2]}", clip_slug=segments[2])
        if (
            len(segments) > 1
            and lowered[0] == "popout"
            and _TWITCH_CHANNEL_RE.match(segments[1])
            and lowered[1] not in _TWITCH_RESERVED_PATHS
        ):
            channel = segments[1].lower()
            return ClipSource(kind="twitch_live", url=f"https://www.twitch.tv/{channel}", channel=channel)
        first = segments[0] if segments else ""
        if first and _TWITCH_CHANNEL_RE.match(first) and first.lower() not in _TWITCH_RESERVED_PATHS:
            channel = first.lower()
            return ClipSource(kind="twitch_live", url=f"https://www.twitch.tv/{channel}", channel=channel)
        raise ClipError(
            422, "INVALID_CLIP_URL", "That Twitch link has no clip, VOD or channel in it. Paste a Twitch clip, VOD or channel link."
        )

    raise ClipError(
        422,
        "UNSUPPORTED_CLIP_SOURCE",
        "Paste a Twitch clip, a Twitch VOD, a Twitch channel or a YouTube link. Other sites are not supported.",
    )


# ---------------------------------------------------------------------------
# Video formats
# ---------------------------------------------------------------------------
VIDEO_MIME_BY_EXT: dict[str, str] = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".avi": "video/avi",
    ".mpg": "video/mpeg",
    ".mpeg": "video/mpeg",
    ".wmv": "video/wmv",
    ".flv": "video/x-flv",
    ".3gp": "video/3gpp",
}
VIDEO_EXT_BY_MIME: dict[str, str] = {
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/webm": ".webm",
    "video/avi": ".avi",
    "video/x-msvideo": ".avi",
    "video/mpeg": ".mpg",
    "video/wmv": ".wmv",
    "video/x-ms-wmv": ".wmv",
    "video/x-flv": ".flv",
    "video/3gpp": ".3gp",
}
SUPPORTED_UPLOAD_HINT = "Upload an MP4, MOV, WebM, AVI, MPEG, WMV, FLV or 3GP video file."


def _mime_for_download(path: Path, source: ClipSource) -> str:
    mime = VIDEO_MIME_BY_EXT.get(path.suffix.lower())
    if mime:
        return mime
    if source.kind == "twitch_vod":
        raise ClipError(
            422,
            "CLIP_FORMAT_UNSUPPORTED",
            "This Twitch VOD downloaded in a format the AI cannot read. Twitch clips work directly. "
            "VODs need ffmpeg on the ai-referee server: install the referee requirements "
            "(imageio-ffmpeg provides it) or system ffmpeg, then restart the service.",
        )
    raise ClipError(422, "CLIP_FORMAT_UNSUPPORTED", "This Twitch clip downloaded in a format the AI cannot read. Try another clip.")


# ---------------------------------------------------------------------------
# Extraction prompt + response schema
# ---------------------------------------------------------------------------
SYSTEM_PROMPT = (
    "You are VANTA Clip Review, a careful video analyst for esports and sports game clips. "
    "You report only what the video evidence supports. You never invent numbers, players or events. "
    "If the footage does not show a statistic, you write \"Not shown\" for that stat."
)

REVIEW_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "game": {
            "type": "string",
            "description": "Common name of the video game shown, for example 'Call of Duty: Warzone' or 'MLB The Show 25'.",
        },
        "category": {
            "type": "string",
            "enum": ["shooter", "sports", "other"],
            "description": "shooter for FPS / battle royale games, sports for sports games, other for everything else.",
        },
        "detail": {
            "type": "string",
            "description": "Sport or genre in lowercase, for example 'baseball', 'basketball', 'battle royale'.",
        },
        "tracked_player": {
            "type": "string",
            "description": "In-game name or gamertag the stats belong to, or 'POV player' when no name is visible.",
        },
        "answer": {
            "type": "string",
            "description": "One short direct sentence with the primary number, for example 'You had 4 kills, 1 assist and 2 deaths in this clip.'",
        },
        "primary": {
            "type": "object",
            "properties": {"label": {"type": "string"}, "value": {"type": "string"}},
            "required": ["label", "value"],
            "additionalProperties": False,
            "description": "The headline stat (Kills for shooters, Runs for baseball, Points for basketball, Goals for soccer).",
        },
        "stats": {
            "type": "array",
            "description": "All reported stats for the tracked player, with the primary stat first. At most 6 items.",
            "items": {
                "type": "object",
                "properties": {"label": {"type": "string"}, "value": {"type": "string"}},
                "required": ["label", "value"],
                "additionalProperties": False,
            },
        },
        "evidence": {
            "type": "array",
            "description": "Up to 4 short items: what on screen proves the numbers, and when.",
            "items": {
                "type": "object",
                "properties": {"time": {"type": "string"}, "note": {"type": "string"}},
                "required": ["time", "note"],
                "additionalProperties": False,
            },
        },
        "confidence": {
            "type": "number",
            "description": "Confidence from 0 to 1 for the primary stat. 0.9+ only when a clear scoreboard or HUD shows the number.",
        },
        "caveats": {
            "type": "string",
            "description": "One short sentence about limits, or an empty string when there are none.",
        },
    },
    "required": [
        "game",
        "category",
        "detail",
        "tracked_player",
        "answer",
        "primary",
        "stats",
        "evidence",
        "confidence",
        "caveats",
    ],
    "additionalProperties": False,
}


def build_prompt(game_hint: str | None, player_hint: str | None) -> str:
    """Build the extraction prompt for one clip review."""
    if game_hint:
        game_line = f'The user says the game is: "{game_hint}".'
    else:
        game_line = "The user did not name the game. Detect it from the footage."
    if player_hint:
        player_line = (
            f'Track this player: "{player_hint}". Find their nameplate, row in the scoreboard, kill feed or HUD and '
            'report ONLY their stats. If you cannot find them anywhere in the clip, track the point-of-view player '
            'instead and say so in "caveats" and "tracked_player".'
        )
    else:
        player_line = (
            "Track the point-of-view player (the player whose gameplay is being recorded, usually the streamer). "
            "Use their in-game name if it is visible."
        )
    return f"""Watch the attached video clip and report the statistics for ONE player.

{game_line}
{player_line}

Follow these rules:
1. Identify the video game shown in the clip and put its common name in "game" (for example "Call of Duty: Warzone", "MLB The Show 25", "NBA 2K26").
2. Choose the stat set by game type:
   - SHOOTER OR BATTLE ROYALE (Warzone, Fortnite, Apex Legends, Rainbow Six Siege, Valorant, Counter-Strike, Halo, etc.): report Kills, Assists and Deaths for the tracked player. The "stats" array MUST contain these three labels in this order: "Kills", "Assists", "Deaths". Count kills from the kill feed and HUD counters; count deaths from respawn, bleed-out, death screen or scoreboard. "primary" is "Kills".
   - BASEBALL (MLB The Show, MLB 2K, etc.): "primary" is "Runs". "stats" must contain "Runs" first: the runs scored by the tracked player's team, from the scorebug or scoreboard at the latest point in the clip. Then add "Hits" if shown, then "RBIs" or the tracked player's own runs if shown.
   - BASKETBALL (NBA 2K, etc.): "primary" is "Points". "stats": "Points", "Rebounds", "Assists".
   - AMERICAN FOOTBALL (Madden NFL, College Football, etc.): "primary" is "Points". "stats": "Points", "Touchdowns", and yards if shown.
   - SOCCER (EA FC / FIFA, eFootball, etc.): "primary" is "Goals". "stats": "Goals", "Assists", "Shots" (only include what is shown).
   - OTHER SPORTS (hockey, tennis, racing, fighting, etc.): "primary" is the tracked player's or team's main score (for example "Goals" in hockey, "Rounds" in boxing or MMA). Add 1 to 3 supporting stats that the clip actually shows.
   - NON-SPORTS GAMES (racing, fighting, party games, etc.): report the main result shown on screen (for example "Placement" or "Rounds won") as "primary", plus 1 to 3 supporting stats that are visible.
3. Use the FINAL numbers from the end-of-match scoreboard, box score or summary screen when the clip shows one. If the clip ends mid-match, report the latest visible numbers and say in "caveats" that the clip is partial.
4. Never guess. Use only numbers that are visible in the video. If a stat is not visible anywhere, set its value to "Not shown". If you can only count events you can see (for example kills from the kill feed), give that count, lower "confidence", and explain it in "caveats".
5. Values are short strings with digits only when possible, for example "4" or "12". Do not put units in "value"; the label carries the unit.
6. "answer" is ONE short direct sentence with the primary number, written to the player, for example: "You had 4 kills, 1 assist and 2 deaths in this clip." or "Your team scored 3 runs in this clip." Use "Your team" for team sports unless the clip clearly shows the tracked player scoring.
7. "tracked_player" is the in-game name or gamertag the stats belong to; use "POV player" when no name is visible.
8. "evidence" lists up to 4 short items. Each has "time" ("M:SS", for example "0:42") and a "note" saying what on screen proves the numbers (scoreboard, scorebug, HUD counter, kill feed, box score). Only list evidence you actually saw.
9. "confidence" is a number from 0 to 1 for the primary stat: 0.9 or higher only when a clear scoreboard or HUD shows the number; 0.5 to 0.7 when counting events or reading a blurry overlay; below 0.4 when mostly guessing.
10. "caveats" is one short sentence about limits (for example "Kills were counted from the kill feed; no final scoreboard is shown."). Use an empty string when there are no caveats.
11. "category" must be "shooter", "sports" or "other". "detail" is the sport or genre in lowercase, for example "baseball", "battle royale", "basketball".
Return only JSON that matches the schema."""


# ---------------------------------------------------------------------------
# Gemini REST client (video understanding + Files API)
# ---------------------------------------------------------------------------
def _clean_text(value: Any, limit: int) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    return " ".join(str(value).split())[:limit].strip()


def _clean_hint(value: str | None, limit: int = 80) -> str | None:
    text = _clean_text(value, limit)
    return text or None


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _clock(seconds: float) -> str:
    total = max(0, int(round(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def _file_chunks(path: Path, size: int = 1024 * 1024) -> AsyncIterator[bytes]:
    async def iterate() -> AsyncIterator[bytes]:
        with path.open("rb") as handle:
            while True:
                chunk = handle.read(size)
                if not chunk:
                    break
                yield chunk

    return iterate()


def _gemini_message(resp: httpx.Response) -> str:
    try:
        data = resp.json()
    except Exception:
        text = (resp.text or "").strip()
        return text[:300] or f"HTTP {resp.status_code}"
    if isinstance(data, dict):
        error = data.get("error", data)
        if isinstance(error, dict):
            message = error.get("message") or error.get("status")
            if message:
                return str(message)[:300]
        elif isinstance(error, str):
            return error[:300]
    return f"HTTP {resp.status_code}"


def _gemini_http_error(resp: httpx.Response, model: str) -> ClipError:
    status = resp.status_code
    message = _gemini_message(resp)
    lowered = message.lower()
    if status in (401, 403) or "api key" in lowered or "api_key" in lowered or "permission denied" in lowered:
        return ClipError(
            502,
            "AI_AUTH_FAILED",
            "Google rejected the Gemini API key. Check GEMINI_API_KEY on the ai-referee server.",
        )
    if status == 429 or "quota" in lowered or "rate limit" in lowered or "resource exhausted" in lowered:
        return ClipError(
            429,
            "AI_RATE_LIMITED",
            "The AI reviewer is busy or over its quota right now. Wait a minute and try again.",
        )
    if status == 404:
        return ClipError(
            502,
            "AI_MODEL_UNAVAILABLE",
            f"Gemini model '{model}' was not found. Set GEMINI_MODEL on the ai-referee server (for example gemini-3.8-flash).",
        )
    if "location is not supported" in lowered or "region" in lowered and "not supported" in lowered:
        return ClipError(502, "AI_REGION_UNSUPPORTED", "The Gemini API is not available from the ai-referee server's region.")
    if status == 400 and any(
        token in lowered
        for token in (
            "unable to process input",
            "unsupported",
            "invalid video",
            "not supported for video",
            "youtube",
            "video",
            "file",
            "media",
            "mime",
        )
    ):
        return ClipError(422, "CLIP_UNREADABLE", f"The AI reviewer could not read this clip ({message}). Check that it is a public clip and try again.")
    if status == 400 or status == 422:
        return ClipError(502, "AI_REQUEST_REJECTED", f"The AI reviewer rejected the request: {message}")
    if status >= 500:
        return ClipError(502, "AI_UPSTREAM_ERROR", "The AI service had a temporary error. Try again in a moment.")
    return ClipError(502, "AI_REQUEST_FAILED", f"The AI reviewer request failed: {message}")


def _json_or_error(resp: httpx.Response, code: str) -> dict[str, Any]:
    try:
        data = resp.json()
    except Exception as exc:
        raise ClipError(502, code, "The AI reviewer returned an unreadable response. Try again.") from exc
    if not isinstance(data, dict):
        raise ClipError(502, code, "The AI reviewer returned an unreadable response. Try again.")
    return data


def _response_text(data: dict[str, Any]) -> str:
    candidates = data.get("candidates")
    if not isinstance(candidates, list) or not candidates:
        feedback = data.get("promptFeedback") if isinstance(data.get("promptFeedback"), dict) else {}
        reason = str(feedback.get("blockReason") or "no answer").lower()
        raise ClipError(502, "AI_BLOCKED", f"The AI reviewer did not analyze this clip ({reason}). Try another clip.")
    candidate = candidates[0] if isinstance(candidates[0], dict) else {}
    content = candidate.get("content") if isinstance(candidate.get("content"), dict) else {}
    parts = content.get("parts") if isinstance(content.get("parts"), list) else []
    texts = [
        str(part.get("text") or "")
        for part in parts
        if isinstance(part, dict) and not part.get("thought") and part.get("text")
    ]
    text = "".join(texts).strip()
    if text:
        return text
    finish = str(candidate.get("finishReason") or "").upper()
    if finish in {"SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "RECITATION", "SPII"}:
        raise ClipError(502, "AI_BLOCKED", f"The AI reviewer refused to analyze this clip ({finish.lower()}). Try another clip.")
    if finish == "MAX_TOKENS":
        raise ClipError(502, "AI_BAD_RESPONSE", "The AI reviewer's answer was cut off. Try again.")
    raise ClipError(502, "AI_BAD_RESPONSE", "The AI reviewer returned an empty answer. Try again.")


class GeminiClient:
    """Minimal async REST client for Gemini generateContent + Files API."""

    def __init__(
        self,
        settings: ClipSettings,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
    ) -> None:
        self.settings = settings
        self._transport = transport
        self._sleep = sleep

    def _client(self, timeout: float | None = None) -> httpx.AsyncClient:
        total = timeout if timeout is not None else self.settings.timeout_seconds
        return httpx.AsyncClient(
            base_url=self.settings.api_base,
            headers={"x-goog-api-key": self.settings.api_key or ""},
            timeout=httpx.Timeout(total, connect=15.0),
            transport=self._transport,
        )

    @staticmethod
    def _network_error(exc: Exception, timeout_message: str) -> ClipError:
        if isinstance(exc, httpx.TimeoutException):
            return ClipError(504, "AI_TIMEOUT", timeout_message)
        return ClipError(502, "AI_UNREACHABLE", "Could not reach the AI reviewer (Gemini API). Check the server's internet connection.")

    async def upload_file(self, path: Path, mime_type: str, display_name: str) -> dict[str, Any]:
        size = path.stat().st_size
        safe_name = _clean_text(display_name, 80) or "clip"
        timeout_message = "Uploading the clip to the AI reviewer timed out. Try a shorter clip."
        try:
            async with self._client() as client:
                start = await client.post(
                    "/upload/v1beta/files",
                    headers={
                        "X-Goog-Upload-Protocol": "resumable",
                        "X-Goog-Upload-Command": "start",
                        "X-Goog-Upload-Header-Content-Length": str(size),
                        "X-Goog-Upload-Header-Content-Type": mime_type,
                        "Content-Type": "application/json",
                    },
                    json={"file": {"display_name": safe_name}},
                )
                if start.status_code >= 400:
                    raise _gemini_http_error(start, self.settings.model)
                upload_url = start.headers.get("x-goog-upload-url")
                if not upload_url:
                    raise ClipError(502, "AI_UPLOAD_FAILED", "The AI reviewer did not return an upload URL. Try again.")
                uploaded = await client.post(
                    upload_url,
                    headers={
                        "Content-Length": str(size),
                        "Content-Type": mime_type,
                        "X-Goog-Upload-Offset": "0",
                        "X-Goog-Upload-Command": "upload, finalize",
                    },
                    content=_file_chunks(path),
                )
                if uploaded.status_code >= 400:
                    raise _gemini_http_error(uploaded, self.settings.model)
                data = _json_or_error(uploaded, "AI_UPLOAD_FAILED")
        except ClipError:
            raise
        except httpx.HTTPError as exc:
            raise self._network_error(exc, timeout_message) from exc
        file_info = data.get("file") if isinstance(data, dict) else None
        if not isinstance(file_info, dict) or not file_info.get("name"):
            raise ClipError(502, "AI_UPLOAD_FAILED", "The AI reviewer did not accept the video upload. Try again.")
        return file_info

    async def wait_until_active(self, file_info: dict[str, Any]) -> dict[str, Any]:
        info = dict(file_info)
        name = str(info.get("name") or "")
        deadline = time.monotonic() + self.settings.timeout_seconds
        try:
            async with self._client() as client:
                while str(info.get("state") or "").upper() == "PROCESSING":
                    if time.monotonic() >= deadline:
                        raise ClipError(504, "AI_TIMEOUT", "The AI reviewer is still processing this video. Try again in a minute.")
                    await self._sleep(2.0)
                    resp = await client.get(f"/v1beta/{name}")
                    if resp.status_code >= 400:
                        raise _gemini_http_error(resp, self.settings.model)
                    data = _json_or_error(resp, "AI_UPLOAD_FAILED")
                    refreshed = data.get("file")
                    if isinstance(refreshed, dict):
                        info = refreshed
        except ClipError:
            raise
        except httpx.HTTPError as exc:
            raise self._network_error(exc, "Checking the uploaded video took too long. Try a shorter clip.") from exc
        state = str(info.get("state") or "").upper()
        if state != "ACTIVE":
            raise ClipError(
                422,
                "CLIP_UNREADABLE",
                "The AI reviewer could not process this video. Check that it is a normal MP4, MOV or WebM clip and try again.",
            )
        if not info.get("uri"):
            raise ClipError(502, "AI_UPLOAD_FAILED", "The AI reviewer did not return a file URI. Try again.")
        return info

    async def delete_file(self, name: str | None) -> None:
        if not name:
            return
        try:
            async with self._client(timeout=20.0) as client:
                await client.delete(f"/v1beta/{name}")
        except Exception:  # best-effort cleanup; Gemini also deletes files after 48h
            logger.debug("clip review: could not delete Gemini file %s", name)

    def _generation_config(self) -> dict[str, Any]:
        return {
            "responseMimeType": "application/json",
            "responseFormat": {"text": {"mimeType": "APPLICATION_JSON", "schema": REVIEW_SCHEMA}},
            "maxOutputTokens": 8192,
        }

    async def _post_generate(self, client: httpx.AsyncClient, part: dict[str, Any], prompt: str) -> httpx.Response:
        body = {
            "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
            "contents": [{"role": "user", "parts": [part, {"text": prompt}]}],
            "generationConfig": self._generation_config(),
        }
        return await client.post(f"/v1beta/models/{self.settings.model}:generateContent", json=body)

    async def generate(self, part: dict[str, Any], prompt: str) -> str:
        timeout_message = "The AI reviewer took too long to watch this clip. Try a shorter clip or try again."
        try:
            async with self._client() as client:
                resp = await self._post_generate(client, part, prompt)
                if resp.status_code == 400 and "mediaProcessing" in part:
                    # Older / non-agentic models reject mediaProcessing: retry once without it.
                    plain = {key: value for key, value in part.items() if key != "mediaProcessing"}
                    resp = await self._post_generate(client, plain, prompt)
                if resp.status_code >= 400:
                    raise _gemini_http_error(resp, self.settings.model)
                data = _json_or_error(resp, "AI_BAD_RESPONSE")
        except ClipError:
            raise
        except httpx.HTTPError as exc:
            raise self._network_error(exc, timeout_message) from exc
        return _response_text(data)


# ---------------------------------------------------------------------------
# Model JSON -> normalized review
# ---------------------------------------------------------------------------
def parse_model_json(text: str) -> dict[str, Any]:
    cleaned = text.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```[A-Za-z0-9_-]*\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    start, end = cleaned.find("{"), cleaned.rfind("}")
    if start < 0 or end <= start:
        raise ClipError(502, "AI_BAD_RESPONSE", "The AI reviewer returned an unreadable answer. Try again.")
    try:
        data = json.loads(cleaned[start : end + 1])
    except json.JSONDecodeError as exc:
        raise ClipError(502, "AI_BAD_RESPONSE", "The AI reviewer returned an unreadable answer. Try again.") from exc
    if not isinstance(data, dict):
        raise ClipError(502, "AI_BAD_RESPONSE", "The AI reviewer returned an unreadable answer. Try again.")
    return data


def _stat_pair(item: Any) -> dict[str, str] | None:
    if not isinstance(item, dict):
        return None
    label = _clean_text(item.get("label"), 32)
    if not label:
        return None
    value = _clean_text(item.get("value"), 40) or "Not shown"
    return {"label": label, "value": value}


def normalize_review(raw: dict[str, Any], meta: dict[str, Any]) -> dict[str, Any]:
    raw_stats = raw.get("stats") if isinstance(raw.get("stats"), list) else []
    stats: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw_stats[:8]:
        pair = _stat_pair(item)
        if pair and pair["label"].lower() not in seen:
            seen.add(pair["label"].lower())
            stats.append(pair)
    primary = _stat_pair(raw.get("primary"))
    if primary:
        # The headline stat always leads the stat list.
        stats = [primary] + [stat for stat in stats if stat["label"].lower() != primary["label"].lower()]
    elif stats:
        primary = stats[0]
    else:
        primary = {"label": "Result", "value": "Not shown"}
        stats = [primary]
    raw_evidence = raw.get("evidence") if isinstance(raw.get("evidence"), list) else []
    evidence: list[dict[str, str]] = []
    for item in raw_evidence[:5]:
        if not isinstance(item, dict):
            continue
        note = _clean_text(item.get("note"), 260)
        if not note:
            continue
        evidence.append({"time": _clean_text(item.get("time"), 16) or "—", "note": note})
    try:
        confidence = float(raw.get("confidence"))
    except (TypeError, ValueError):
        confidence = 0.0
    confidence = round(min(1.0, max(0.0, confidence)), 2)
    category = _clean_text(raw.get("category"), 16).lower()
    if category not in ("shooter", "sports", "other"):
        category = "other"
    answer = _clean_text(raw.get("answer"), 400)
    if not answer:
        answer = f"{primary['label']}: {primary['value']}."
    caveats = _clean_text(raw.get("caveats"), 300)
    if caveats.lower().strip(" .") in {"", "none", "n/a", "na", "no caveats"}:
        caveats = ""
    return {
        "review_id": f"cr_{uuid.uuid4().hex[:12]}",
        "status": "completed",
        "created_at": _iso_now(),
        "reviewed_in_ms": int(meta["reviewed_in_ms"]),
        "model": str(meta["model"]),
        "source": meta["source"],
        "game": _clean_text(raw.get("game"), 80) or "Unknown game",
        "category": category,
        "detail": _clean_text(raw.get("detail"), 40).lower(),
        "tracked_player": _clean_text(raw.get("tracked_player"), 60) or "POV player",
        "answer": answer,
        "primary": primary,
        "stats": stats,
        "evidence": evidence,
        "confidence": confidence,
        "caveats": caveats,
        "engine": "ocr" if str(meta.get("engine") or "gemini") == "ocr" else "gemini",
    }


# ---------------------------------------------------------------------------
# Twitch clip / VOD download (yt-dlp)
# ---------------------------------------------------------------------------
@dataclass(frozen=True)
class DownloadedClip:
    path: Path
    title: str | None = None
    duration_seconds: float | None = None
    read_start_seconds: float | None = None
    read_end_seconds: float | None = None
    selected_start_seconds: float | None = None
    selected_end_seconds: float | None = None
    partial_segment: bool = False
    video_id: str | None = None


def ytdlp_command(settings: ClipSettings) -> list[str] | None:
    """How to run yt-dlp on this server, or None when it is not installed."""
    if settings.ytdlp_bin:
        return [settings.ytdlp_bin]
    try:
        import yt_dlp  # noqa: F401
    except Exception:
        pass
    else:
        return [sys.executable, "-m", "yt_dlp"]
    found = shutil.which("yt-dlp")
    return [found] if found else None


def _ffmpeg_location_args() -> list[str]:
    """Point yt-dlp at the bundled imageio-ffmpeg binary when the system has no ffmpeg.

    Twitch VODs use separate video and audio HLS streams, so yt-dlp needs ffmpeg to merge
    them into one MP4. requirements.txt ships imageio-ffmpeg (also used for audio probing).
    """
    if shutil.which("ffmpeg"):
        return []
    try:
        import imageio_ffmpeg

        exe = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return []
    return ["--ffmpeg-location", exe] if exe else []


def _hms(seconds: float) -> str:
    total = max(0, int(seconds))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}"


def _section_time(value: float, *, plain: bool = False) -> str:
    total = max(0.0, float(value))
    if plain or abs(total - round(total)) > 1e-6:
        return f"{total:.3f}".rstrip("0").rstrip(".")
    return _hms(total)


def _download_section_args(start_seconds: float, end_seconds: float, *, avoid_zero_start: bool = False) -> list[str]:
    """Download only one time range with yt-dlp + ffmpeg; force keyframes so the cut is exact.

    An in-progress Twitch VOD ignores a section that starts at 0 (it records from the live edge),
    so the caller can ask for a tiny non-zero start instead. When either bound is fractional, both
    bounds use plain seconds (yt-dlp accepts "*0.001-60").
    """
    start = max(0.0, float(start_seconds))
    zero_live = avoid_zero_start and start <= 0
    if zero_live:
        start = 0.001
    end = max(start + (0.001 if zero_live else 1.0), float(end_seconds))
    use_plain = any(abs(value - round(value)) > 1e-6 for value in (start, end))
    span = f"*{_section_time(start, plain=use_plain)}-{_section_time(end, plain=use_plain)}"
    return ["--download-sections", span, "--force-keyframes-at-cuts"]


@dataclass(frozen=True)
class ClipWindow:
    """The part of a URL video to download and read, from the user's start/stop times."""

    download_start: int
    download_end: int | None
    read_start: int
    read_end: int | None
    selected_start: int | None = None
    selected_end: int | None = None
    partial_segment: bool = False


def _plan_clip_window(
    label: str,
    duration_seconds: float | None,
    *,
    max_seconds: int,
    start_seconds: int | None,
    end_seconds: int | None,
) -> ClipWindow:
    """URL view of clip_ocr.plan_time_window: which section to download and read."""
    try:
        window = clip_ocr.plan_time_window(
            duration_seconds,
            max_seconds=max_seconds,
            start_seconds=start_seconds,
            end_seconds=end_seconds,
            label=label,
        )
    except clip_ocr.OcrError as exc:
        raise ClipError(exc.status_code, exc.code, exc.message) from exc
    if window is None:
        return ClipWindow(download_start=0, download_end=None, read_start=0, read_end=None)
    return ClipWindow(
        download_start=0 if window.whole_video else int(window.read_start),
        download_end=None if window.whole_video else int(window.read_end),
        read_start=int(window.read_start),
        read_end=int(window.read_end),
        selected_start=int(window.selected_start),
        selected_end=int(window.selected_end),
        partial_segment=window.partial_segment,
    )


def download_twitch_clip(
    url: str,
    dest_dir: str | Path,
    *,
    max_seconds: int = 1200,
    timeout: float = 180.0,
    start_seconds: int | None = None,
    end_seconds: int | None = None,
    live_channel: bool = False,
) -> DownloadedClip:
    """Download one Twitch clip / VOD / live channel into dest_dir with yt-dlp (blocking; run in a thread).

    A live channel link asks yt-dlp for the stream's current VOD (--live-from-start), then cuts the
    selected start/stop section from that VOD. A finished VOD link works the same way.
    """
    base = ytdlp_command(ClipSettings.from_env())
    if base is None:
        raise ClipError(
            503,
            "CLIP_DOWNLOADER_MISSING",
            "Twitch clips need yt-dlp on the ai-referee server. Run: pip install -r ai-referee/requirements.txt, then restart the service.",
        )
    dest = Path(dest_dir)
    base_cmd = [*base, "--no-playlist", "--no-warnings", "--socket-timeout", "20"]
    meta_cmd = [*base_cmd, *(["--live-from-start"] if live_channel else []), "-J", url]

    try:
        meta_run = subprocess.run(meta_cmd, capture_output=True, text=True, timeout=min(60.0, timeout), check=False)
    except subprocess.TimeoutExpired as exc:
        raise ClipError(504, "CLIP_DOWNLOAD_TIMEOUT", "Opening this Twitch clip took too long. Try again.") from exc
    except OSError as exc:
        raise ClipError(503, "CLIP_DOWNLOADER_MISSING", "yt-dlp could not be started on the ai-referee server.") from exc
    if meta_run.returncode != 0:
        stderr_lower = (meta_run.stderr or "").lower()
        logger.warning("clip metadata failed for %s: %s", url, _tail_line(meta_run.stderr))
        if live_channel and any(needle in stderr_lower for needle in ("not currently live", "is offline", "not live")):
            raise ClipError(
                422,
                "TWITCH_CHANNEL_OFFLINE",
                "This Twitch channel is not live now. Paste the channel's VOD link from Past Broadcasts "
                "(twitch.tv/videos/...), or paste a Twitch clip.",
            )
        if live_channel:
            raise ClipError(
                422,
                "TWITCH_CHANNEL_OFFLINE",
                "Could not open this Twitch live channel. Check the channel name. A VOD link "
                "(twitch.tv/videos/...) also works.",
            )
        raise ClipError(422, "CLIP_DOWNLOAD_FAILED", "Could not open this Twitch video. It may be deleted, private or region-locked. Try another clip.")
    try:
        info = json.loads(meta_run.stdout or "{}")
    except json.JSONDecodeError:
        info = {}
    if not isinstance(info, dict):
        info = {}
    resolved_url = url
    resolved_video_id: str | None = None
    in_progress = False
    if live_channel:
        webpage = str(info.get("webpage_url") or info.get("original_url") or "")
        match = re.search(r"/videos/(\d+)", webpage)
        if not match:
            id_match = re.search(r"(\d{5,})", str(info.get("id") or ""))
            if id_match and info.get("_type") == "video":
                match = id_match
        if not match:
            raise ClipError(
                422,
                "TWITCH_VOD_UNAVAILABLE",
                "This Twitch live stream has no public VOD that the server can cut yet. Wait for the stream to end "
                "and paste the VOD link, or paste a Twitch clip.",
            )
        resolved_video_id = match.group(1)
        resolved_url = f"https://www.twitch.tv/videos/{resolved_video_id}"
        in_progress = True
    else:
        if info.get("is_live") and info.get("_type") != "video":
            raise ClipError(422, "LIVE_CHANNEL_NOT_SUPPORTED", _TWITCH_LIVE_MSG)
        in_progress = bool(info.get("is_live")) or info.get("live_status") == "is_live"
        if info.get("_type") == "video":
            id_match = re.search(r"(\d{5,})", str(info.get("id") or ""))
            if id_match:
                resolved_video_id = id_match.group(1)
    raw_duration = info.get("duration")
    duration_seconds = float(raw_duration) if isinstance(raw_duration, (int, float)) and raw_duration > 0 else None
    if live_channel and duration_seconds is None:
        raise ClipError(
            422,
            "TWITCH_VOD_UNAVAILABLE",
            "Twitch did not report how long this live stream is yet. Wait a moment and try again, or paste the "
            "VOD link (twitch.tv/videos/...).",
        )
    if start_seconds is None and end_seconds is None:
        if live_channel:
            length = f" It is {_clock(duration_seconds)} long right now." if duration_seconds is not None else ""
            raise ClipError(422, "TWITCH_TIME_REQUIRED", f"{_TWITCH_TIME_REQUIRED_MESSAGE}{length}")
        if duration_seconds is not None and duration_seconds > max_seconds:
            raise ClipError(
                422,
                "CLIP_TOO_LONG",
                f"This Twitch video is {_clock(duration_seconds)} long. Clip review reads up to {max(1, max_seconds // 60)} "
                "minutes at a time. Set a start time and a stop time to read one game part of it, paste a shorter clip "
                "or use Gemini AI.",
            )
    window = _plan_clip_window(
        "Twitch video",
        duration_seconds,
        max_seconds=max_seconds,
        start_seconds=start_seconds,
        end_seconds=end_seconds,
    )
    section_args = (
        _download_section_args(
            window.download_start,
            window.download_end,
            avoid_zero_start=in_progress and window.download_start <= 0,
        )
        if window.download_end is not None
        else []
    )
    title = _clean_text(info.get("title"), 120) or None

    out_template = str(dest / "source.%(ext)s")
    cmd = [
        *base_cmd,
        "--no-progress",
        "--retries",
        "2",
        *_ffmpeg_location_args(),
        *section_args,
        "-f",
        "best[ext=mp4][height<=1080]/best[ext=mp4][height<=720]/best[ext=mp4]/best[height<=720]/best",
        "-o",
        out_template,
        resolved_url,
    ]
    try:
        run = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ClipError(504, "CLIP_DOWNLOAD_TIMEOUT", "Downloading this Twitch video took too long. Try a shorter clip.") from exc
    except OSError as exc:
        raise ClipError(503, "CLIP_DOWNLOADER_MISSING", "yt-dlp could not be started on the ai-referee server.") from exc
    candidates = [path for path in dest.glob("source.*") if path.is_file() and path.stat().st_size > 0]
    if not candidates:
        logger.warning("clip download failed for %s: %s", resolved_url, _tail_line(run.stderr) or f"yt-dlp exit {run.returncode}")
        raise ClipError(422, "CLIP_DOWNLOAD_FAILED", "Could not download this Twitch video. It may be deleted, private or region-locked. Try another clip.")
    path = max(candidates, key=lambda item: item.stat().st_size)
    has_window = window.selected_start is not None
    return DownloadedClip(
        path=path,
        title=title,
        duration_seconds=duration_seconds,
        read_start_seconds=float(window.read_start) if has_window else None,
        read_end_seconds=float(window.read_end) if has_window and window.read_end is not None else None,
        selected_start_seconds=float(window.selected_start) if window.selected_start is not None else None,
        selected_end_seconds=float(window.selected_end) if window.selected_end is not None else None,
        partial_segment=bool(window.partial_segment),
        video_id=resolved_video_id,
    )


def _ytdlp_js_args() -> list[str]:
    """Let yt-dlp solve YouTube's JS challenge with Node when the server has it."""
    if shutil.which("node"):
        return ["--js-runtimes", "node"]
    return []


def _ytdlp_access_args(settings: ClipSettings) -> list[str]:
    """Optional YouTube access overrides for servers YouTube blocks: cookies file and/or proxy."""
    args: list[str] = []
    cookies = (settings.ytdlp_cookies_file or "").strip()
    if cookies and Path(cookies).is_file():
        args += ["--cookies", cookies]
    proxy = (settings.ytdlp_proxy or "").strip()
    if proxy:
        args += ["--proxy", proxy]
    return args


def download_youtube_clip(
    url: str,
    dest_dir: str | Path,
    *,
    max_seconds: int = 1200,
    timeout: float = 180.0,
    start_seconds: int | None = None,
    end_seconds: int | None = None,
) -> DownloadedClip:
    """Download one YouTube video / Short locally with yt-dlp so the free OCR reader can open it.

    Gemini reviews use YouTube's fileData URI directly and never call this. Blocking; run in a thread.
    """
    settings = ClipSettings.from_env()
    base = ytdlp_command(settings)
    if base is None:
        raise ClipError(
            503,
            "CLIP_DOWNLOADER_MISSING",
            "YouTube links need yt-dlp on the ai-referee server for local reading. Run: pip install -r ai-referee/requirements.txt, then restart the service.",
        )
    dest = Path(dest_dir)
    base_cmd = [
        *base,
        "--no-playlist",
        "--no-warnings",
        "--socket-timeout",
        "20",
        *_ytdlp_js_args(),
        *_ytdlp_access_args(settings),
    ]

    # Metadata first, with a short timeout. If it fails, still try the download and use its own limit.
    info: dict[str, Any] = {}
    try:
        meta_run = subprocess.run(
            [*base_cmd, "--skip-download", "-J", url], capture_output=True, text=True, timeout=min(60.0, timeout), check=False
        )
        if meta_run.returncode == 0:
            parsed = json.loads(meta_run.stdout or "{}")
            if isinstance(parsed, dict):
                info = parsed
    except (subprocess.TimeoutExpired, OSError, json.JSONDecodeError):
        info = {}
    if info.get("is_live"):
        raise ClipError(422, "LIVE_CHANNEL_NOT_SUPPORTED", "That YouTube link is a live stream. Paste a finished video or Short instead.")
    raw_duration = info.get("duration")
    duration_seconds = float(raw_duration) if isinstance(raw_duration, (int, float)) and raw_duration > 0 else None
    if start_seconds is None and end_seconds is None and duration_seconds is not None and duration_seconds > max_seconds:
        raise ClipError(
            422,
            "CLIP_TOO_LONG",
            f"This YouTube video is {_clock(duration_seconds)} long. Local reading reads up to {max(1, max_seconds // 60)} "
            "minutes at a time. Set a start time and a stop time to read one game part of the video, paste a shorter "
            "clip or use Gemini AI.",
        )
    window = _plan_clip_window(
        "YouTube video",
        duration_seconds,
        max_seconds=max_seconds,
        start_seconds=start_seconds,
        end_seconds=end_seconds,
    )
    section_args = (
        _download_section_args(window.download_start, window.download_end) if window.download_end is not None else []
    )
    has_window = start_seconds is not None or end_seconds is not None
    title = _clean_text(info.get("title"), 120) or None

    out_template = str(dest / "source.%(ext)s")
    cmd = [
        *base_cmd,
        "--no-progress",
        "--retries",
        "2",
        *_ffmpeg_location_args(),
        *section_args,
        "--merge-output-format",
        "mp4",
        "-f",
        # YouTube mostly serves DASH video-only streams now, so pick video + audio and
        # let ffmpeg merge them. Prefer H.264 (avc1) + m4a: OpenCV reads that reliably.
        "bv*[ext=mp4][height<=720][vcodec^=avc1]+ba[ext=m4a]/"
        "bv*[height<=720][vcodec^=avc1]+ba/"
        "b[ext=mp4][height<=720]/"
        "bv*[ext=mp4][height<=720]+ba/"
        "bv*+ba/b",
        # Without metadata (probe failed) let yt-dlp reject videos that pass the length cap,
        # unless a start/stop window already limits the download to one section.
        *([] if info or has_window else ["--match-filter", f"duration <= {max(1, int(max_seconds))}"]),
        "-o",
        out_template,
        url,
    ]
    try:
        run = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as exc:
        raise ClipError(504, "CLIP_DOWNLOAD_TIMEOUT", "Downloading this YouTube video took too long. Try a shorter clip.") from exc
    except OSError as exc:
        raise ClipError(503, "CLIP_DOWNLOADER_MISSING", "yt-dlp could not be started on the ai-referee server.") from exc
    candidates = [path for path in dest.glob("source.*") if path.is_file() and path.stat().st_size > 0]
    if not candidates:
        logger.warning("youtube download failed for %s: %s", url, _tail_line(run.stderr) or f"yt-dlp exit {run.returncode}")
        failed_text = (run.stderr or "").lower()
        if any(
            needle in failed_text
            for needle in (
                "video unavailable",
                "content isn\u2019t available",
                "content isn't available",
                "this video is not available",
            )
        ):
            raise ClipError(
                422,
                "CLIP_DOWNLOAD_FAILED",
                "YouTube will not give this video to the server. It may be removed, private, age-restricted, or blocked "
                "on server networks. Download the video on your phone or PC, then use Upload file. On your own server, "
                "set YTDLP_COOKIES_FILE or YTDLP_PROXY and restart the service.",
            )
        if "sign in to confirm" in failed_text or "not a bot" in failed_text:
            raise ClipError(
                422,
                "CLIP_DOWNLOAD_FAILED",
                "YouTube asked this server to sign in before it gives the video. Set YTDLP_COOKIES_FILE to a YouTube "
                "cookies file and restart the service, or download the video and use Upload file.",
            )
        raise ClipError(
            422,
            "CLIP_DOWNLOAD_FAILED",
            "Could not download this YouTube video. It may be longer than the local limit, private, age-restricted or "
            "blocked. Try another clip or upload the video file.",
        )
    path = max(candidates, key=lambda item: item.stat().st_size)
    has_window = window.selected_start is not None
    return DownloadedClip(
        path=path,
        title=title,
        duration_seconds=duration_seconds,
        read_start_seconds=float(window.read_start) if has_window else None,
        read_end_seconds=float(window.read_end) if has_window and window.read_end is not None else None,
        selected_start_seconds=float(window.selected_start) if window.selected_start is not None else None,
        selected_end_seconds=float(window.selected_end) if window.selected_end is not None else None,
        partial_segment=bool(window.partial_segment),
    )


def _tail_line(text: str | None) -> str:
    lines = [line.strip() for line in (text or "").splitlines() if line.strip()]
    return lines[-1][:300] if lines else ""


# ---------------------------------------------------------------------------
# Reviewer orchestration
# ---------------------------------------------------------------------------
class ClipReviewer:
    """Watches one clip (URL or uploaded file) and returns a normalized review."""

    def __init__(
        self,
        settings: ClipSettings,
        *,
        gemini: GeminiClient | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Callable[[float], Awaitable[Any]] = asyncio.sleep,
        downloader: Callable[..., DownloadedClip] | None = None,
        youtube_downloader: Callable[..., DownloadedClip] | None = None,
    ) -> None:
        self.settings = settings
        self.gemini = gemini or GeminiClient(settings, transport=transport, sleep=sleep)
        self.downloader = downloader or download_twitch_clip
        self.youtube_downloader = youtube_downloader or download_youtube_clip

    def health(self) -> dict[str, Any]:
        status = _ocr_status(self.settings)
        config = _ocr_config(self.settings)
        ocr_games = clip_ocr.ocr_games(config)
        ocr_ready = bool(status.get("ready")) and bool(ocr_games)
        ai_configured = bool(self.settings.api_key)
        return {
            "status": "ok",
            "service": "vanta-clip-review",
            "configured": ai_configured or ocr_ready,
            "ai_configured": ai_configured,
            "ocr_ready": ocr_ready,
            "ocr_backend": self.settings.ocr_backend,
            "ocr_games": ocr_games,
            "ocr_max_seconds": self.settings.ocr_max_seconds,
            "engines": list(CLIP_ENGINES),
            "model": self.settings.model,
            "downloader": "yt-dlp" if ytdlp_command(self.settings) else "missing",
            "upload_limit_mb": self.settings.upload_limit_mb,
            "max_twitch_seconds": self.settings.max_twitch_seconds,
            "supported_sources": ["youtube", "twitch_clip", "twitch_vod", "twitch_live", "upload"],
        }

    def _resolve_template_key(self, game_hint: str | None) -> tuple[str | None, dict[str, Any]]:
        config = _ocr_config(self.settings)
        return clip_ocr.resolve_template(game_hint, config), config

    def _require_ocr_ready(self) -> None:
        status = _ocr_status(self.settings)
        if status.get("ready"):
            return
        if not self.settings.ocr_enabled:
            raise ClipError(
                503,
                "OCR_NOT_INSTALLED",
                "The free local reader is turned off on the server (CLIP_REVIEW_OCR_ENABLED=0). Turn it on and restart the service, or connect a Gemini key.",
            )
        missing = ", ".join(str(item) for item in (status.get("missing") or [])) or "OCR packages"
        raise ClipError(
            503,
            "OCR_NOT_INSTALLED",
            f"The free local reader is not installed on this server (missing: {missing}). Run: pip install -r ai-referee/requirements.txt, then restart the service.",
        )

    def choose_engine(self, requested: str | None, game_hint: str | None) -> str:
        """Pick 'ocr' or 'gemini' for one request, or raise ClipError when no reader can run it."""
        engine = (requested or "auto").strip().lower() or "auto"
        if engine not in CLIP_ENGINES:
            raise ClipError(422, "INVALID_ENGINE", "Reader must be auto, ocr or gemini.")
        if engine == "gemini":
            self.require_configured()
            return "gemini"
        template_key, config = self._resolve_template_key(game_hint)
        if engine == "ocr":
            self._require_ocr_ready()
            if not template_key:
                if _clean_hint(game_hint):
                    raise ClipError(422, "OCR_GAME_NOT_SUPPORTED", _ocr_game_not_supported_message(config))
                raise ClipError(422, "OCR_GAME_REQUIRED", _OCR_GAME_REQUIRED_MESSAGE)
            return "ocr"
        # auto: free local reader first, Gemini second.
        if template_key and self._ocr_ready():
            return "ocr"
        if self.settings.api_key:
            return "gemini"
        self._require_ocr_ready()
        if _clean_hint(game_hint):
            raise ClipError(422, "OCR_GAME_NOT_SUPPORTED", _ocr_game_not_supported_message(config))
        raise ClipError(422, "OCR_GAME_REQUIRED", _OCR_GAME_REQUIRED_MESSAGE)

    def _ocr_ready(self) -> bool:
        status = _ocr_status(self.settings)
        return bool(status.get("ready")) and bool(clip_ocr.ocr_games(_ocr_config(self.settings)))

    def require_configured(self) -> None:
        if not self.settings.api_key:
            raise ClipError(
                503,
                "AI_REVIEWER_NOT_CONFIGURED",
                "Gemini AI is not connected. Add GEMINI_API_KEY to ai-referee/.env and restart the service, or use the free local reader.",
            )

    # --- AI Stream Sandbox: real BO6 Gun Game HUD read (local OCR only) ------------------
    async def scan_sandbox_vod(self, url: str) -> dict[str, Any]:
        """Read one Twitch VOD's Black Ops 6 Gun Game HUD with the local reader (blocking steps in threads).

        Returns the POV player's real kill timeline: `events` (video seconds -> kill count) and the
        end-screen `final` result. The sandbox replays these kills on its own clock instead of a
        simulated pace. No Gemini key is used and nothing is written to any wallet, match or prize payment.
        """
        import bo6_gun_game

        settings = self.settings
        try:
            source = parse_clip_url(url)
        except ClipError:
            raise
        if source.kind != "twitch_vod" or not source.video_id:
            raise ClipError(
                422,
                "SANDBOX_VOD_REQUIRED",
                "The Real HUD reader needs a Twitch VOD link (twitch.tv/videos/...). Twitch clips and live channels are not supported.",
            )
        self._require_ocr_ready()
        try:
            clip_ocr.acquire_ocr_slot()
        except clip_ocr.OcrError as exc:
            raise ClipError(exc.status_code, exc.code, exc.message) from exc
        try:
            with tempfile.TemporaryDirectory(prefix="vanta-sandbox-") as tmp:
                try:
                    clip = await asyncio.to_thread(
                        self.downloader,
                        source.url,
                        tmp,
                        max_seconds=settings.max_twitch_seconds,
                        timeout=settings.download_timeout_seconds,
                    )
                except ClipError as exc:
                    if exc.code == "CLIP_TOO_LONG":
                        raise ClipError(
                            422,
                            "VOD_TOO_LONG",
                            f"This Twitch video is longer than {max(1, settings.max_twitch_seconds // 60)} minutes. "
                            "The Real HUD reader reads one full VOD at a time up to that limit.",
                        ) from exc
                    raise
                except Exception as exc:
                    raise ClipError(502, "CLIP_DOWNLOAD_FAILED", "Could not download this Twitch VOD. Try again.") from exc
                options = clip_ocr.OcrOptions(
                    backend=settings.ocr_backend,
                    languages=settings.ocr_languages,
                    gpu=settings.ocr_gpu,
                )
                try:
                    engine = await asyncio.to_thread(clip_ocr._get_engine, options)
                    scan = await asyncio.to_thread(bo6_gun_game.scan_gun_game_video, clip.path, engine=engine)
                except ClipError:
                    raise
                except Exception as exc:
                    logger.exception("sandbox HUD scan failed for %s", source.url)
                    raise ClipError(
                        502,
                        "SANDBOX_SCAN_FAILED",
                        "The local reader could not read this VOD. Check that it is a Black Ops 6 Gun Game video, then try again.",
                    ) from exc
        finally:
            clip_ocr.release_ocr_slot()
        final = scan.get("final") or None
        live = scan.get("live") or {}
        return {
            "video_id": source.video_id or clip.video_id,
            "url": source.url,
            "title": clip.title,
            "duration_seconds": clip.duration_seconds or scan.get("duration_seconds"),
            "reader": clip_ocr.model_label(settings.ocr_backend),
            "game": "Black Ops 6 Gun Game",
            "tracked_player": "POV player",
            "events": scan.get("events") or [],
            "final": final,
            "live": live,
            "live_kills": int(live.get("kills") or 0),
            "final_kills": int(final["kills"]) if final else None,
            "warnings": scan.get("warnings") or [],
            "elapsed_seconds": scan.get("elapsed_seconds"),
        }

    async def review_url(
        self,
        url: str,
        game_hint: str | None = None,
        player_hint: str | None = None,
        engine: str | None = "auto",
        start_seconds: int | None = None,
        end_seconds: int | None = None,
    ) -> dict[str, Any]:
        started = time.monotonic()
        source = parse_clip_url(url)
        selected = self.choose_engine(engine, game_hint)
        if selected == "ocr":
            return await self._review_url_ocr(
                source, started, game_hint, player_hint, start_seconds=start_seconds, end_seconds=end_seconds
            )
        if source.kind == "twitch_live":
            raise ClipError(422, "TWITCH_LIVE_NEEDS_LOCAL_READER", _TWITCH_LIVE_NEEDS_LOCAL_MSG)
        return await self._review_url_gemini(source, started, game_hint, player_hint)

    async def _review_url_gemini(
        self, source: ClipSource, started: float, game_hint: str | None, player_hint: str | None
    ) -> dict[str, Any]:
        if source.kind == "twitch_live":
            raise ClipError(422, "TWITCH_LIVE_NEEDS_LOCAL_READER", _TWITCH_LIVE_NEEDS_LOCAL_MSG)
        self.require_configured()
        prompt = build_prompt(_clean_hint(game_hint), _clean_hint(player_hint))

        if source.kind == "youtube":
            part: dict[str, Any] = {"fileData": {"fileUri": source.url}, "mediaProcessing": "AUTO"}
            text = await self.gemini.generate(part, prompt)
            source_out: dict[str, Any] = {
                "kind": "youtube",
                "url": source.url,
                "label": "YouTube video",
                "title": None,
                "duration_seconds": None,
                "video_id": source.youtube_id,
            }
        else:
            display = "twitch clip" if source.kind == "twitch_clip" else "twitch vod"
            with tempfile.TemporaryDirectory(prefix="vanta-clip-") as tmp:
                try:
                    clip = await asyncio.to_thread(
                        self.downloader,
                        source.url,
                        tmp,
                        max_seconds=self.settings.max_twitch_seconds,
                        timeout=self.settings.download_timeout_seconds,
                    )
                except ClipError:
                    raise
                except Exception as exc:
                    raise ClipError(502, "CLIP_DOWNLOAD_FAILED", "Could not download this Twitch clip. Try again.") from exc
                mime = _mime_for_download(clip.path, source)
                text = await self._generate_from_path(clip.path, mime, f"vanta-{display}", prompt)
            source_out = {
                "kind": source.kind,
                "url": source.url,
                "label": "Twitch clip" if source.kind == "twitch_clip" else "Twitch VOD",
                "title": clip.title,
                "duration_seconds": clip.duration_seconds,
                "clip_slug": source.clip_slug,
                "video_id": source.video_id,
            }

        result = normalize_review(
            parse_model_json(text),
            {
                "reviewed_in_ms": int((time.monotonic() - started) * 1000),
                "model": self.settings.model,
                "source": source_out,
                "engine": "gemini",
            },
        )
        logger.info(
            "clip review %s: %s -> %s (%s %s) in %dms",
            result["review_id"],
            source.kind,
            result["game"],
            result["primary"]["label"],
            result["primary"]["value"],
            result["reviewed_in_ms"],
        )
        return result

    async def review_file(
        self,
        path: Path,
        mime_type: str,
        display_name: str,
        game_hint: str | None = None,
        player_hint: str | None = None,
        engine: str | None = "auto",
        start_seconds: int | None = None,
        end_seconds: int | None = None,
    ) -> dict[str, Any]:
        started = time.monotonic()
        selected = self.choose_engine(engine, game_hint)
        source_out = {
            "kind": "upload",
            "url": None,
            "label": "Uploaded video",
            "title": _clean_text(display_name, 120) or "upload.mp4",
            "duration_seconds": None,
            "size_mb": round(path.stat().st_size / (1024 * 1024), 2),
        }
        if selected == "ocr":
            template_key, config = self._resolve_template_key(game_hint)
            if not template_key:
                raise ClipError(422, "OCR_GAME_REQUIRED", _OCR_GAME_REQUIRED_MESSAGE)
            start = max(0, int(start_seconds)) if start_seconds is not None else None
            end = int(end_seconds) if end_seconds is not None else None
            if (start is not None and end is not None and end <= start) or (end is not None and end <= 0):
                raise ClipError(422, "INVALID_TIME_RANGE", "Stop time must be after the start time.")
            return await self._run_ocr(
                path,
                template_key,
                config,
                source_out=source_out,
                started=started,
                player_name=_clean_hint(player_hint),
                start_seconds=float(start) if start is not None else None,
                end_seconds=float(end) if end is not None else None,
            )
        self.require_configured()
        prompt = build_prompt(_clean_hint(game_hint), _clean_hint(player_hint))
        text = await self._generate_from_path(path, mime_type, display_name, prompt)
        result = normalize_review(
            parse_model_json(text),
            {
                "reviewed_in_ms": int((time.monotonic() - started) * 1000),
                "model": self.settings.model,
                "source": source_out,
                "engine": "gemini",
            },
        )
        logger.info(
            "clip review %s: upload -> %s (%s %s) in %dms",
            result["review_id"],
            result["game"],
            result["primary"]["label"],
            result["primary"]["value"],
            result["reviewed_in_ms"],
        )
        return result

    async def _review_url_ocr(
        self,
        source: ClipSource,
        started: float,
        game_hint: str | None,
        player_hint: str | None,
        start_seconds: int | None = None,
        end_seconds: int | None = None,
    ) -> dict[str, Any]:
        """Free local path: download the game part (Twitch or YouTube) to a temp folder, then read it with OCR."""
        template_key, config = self._resolve_template_key(game_hint)
        if not template_key:
            raise ClipError(422, "OCR_GAME_REQUIRED", _OCR_GAME_REQUIRED_MESSAGE)
        if source.kind == "youtube":
            label, downloader = "YouTube video", self.youtube_downloader
            id_fields: dict[str, Any] = {"video_id": source.youtube_id}
        elif source.kind == "twitch_live":
            label, downloader = "Twitch live stream", self.downloader
            id_fields = {"channel": source.channel}
        else:
            label = "Twitch clip" if source.kind == "twitch_clip" else "Twitch VOD"
            downloader = self.downloader
            id_fields = {"clip_slug": source.clip_slug, "video_id": source.video_id}
        # Local reading is bounded by the OCR length limit. Start/stop times pick one game part;
        # without them, reject a long video before downloading.
        download_limit = int(min(self.settings.max_twitch_seconds, self.settings.ocr_max_seconds))
        start = max(0, int(start_seconds)) if start_seconds is not None else None
        end = int(end_seconds) if end_seconds is not None else None
        if source.kind == "twitch_live" and start is None and end is None:
            raise ClipError(422, "TWITCH_TIME_REQUIRED", _TWITCH_TIME_REQUIRED_MESSAGE)
        download_kwargs: dict[str, Any] = {
            "max_seconds": download_limit,
            "timeout": self.settings.download_timeout_seconds,
        }
        if start is not None:
            download_kwargs["start_seconds"] = start
        if end is not None:
            download_kwargs["end_seconds"] = end
        if source.kind == "twitch_live":
            download_kwargs["live_channel"] = True
        # Reserve the single local worker before downloading, so a second request fails fast with OCR_BUSY.
        try:
            clip_ocr.acquire_ocr_slot()
        except clip_ocr.OcrError as exc:
            raise ClipError(exc.status_code, exc.code, exc.message) from exc
        try:
            with tempfile.TemporaryDirectory(prefix="vanta-clip-") as tmp:
                try:
                    clip = await asyncio.to_thread(
                        downloader,
                        source.url,
                        tmp,
                        **download_kwargs,
                    )
                except ClipError:
                    raise
                except Exception as exc:
                    raise ClipError(502, "CLIP_DOWNLOAD_FAILED", f"Could not download this {label.lower()}. Try again.") from exc
                source_out: dict[str, Any] = {
                    "kind": source.kind,
                    "url": source.url,
                    "label": label,
                    "title": clip.title,
                    "duration_seconds": clip.duration_seconds,
                    **id_fields,
                }
                if source.kind == "twitch_live":
                    source_out["video_id"] = clip.video_id
                if clip.selected_start_seconds is not None:
                    source_out["clip_start_seconds"] = clip.read_start_seconds
                    source_out["clip_end_seconds"] = clip.read_end_seconds
                    source_out["selected_start_seconds"] = clip.selected_start_seconds
                    source_out["selected_end_seconds"] = clip.selected_end_seconds
                    source_out["partial_segment"] = bool(clip.partial_segment)
                return await self._run_ocr(
                    clip.path,
                    template_key,
                    config,
                    source_out=source_out,
                    started=started,
                    player_name=_clean_hint(player_hint),
                    slot_held=True,
                    clock_offset_seconds=float(clip.read_start_seconds or 0),
                    read_seconds=(
                        float(clip.read_end_seconds - clip.read_start_seconds)
                        if clip.read_start_seconds is not None and clip.read_end_seconds is not None
                        else None
                    ),
                    partial_segment=bool(clip.partial_segment),
                    fill_duration_from_outcome=clip.selected_start_seconds is None,
                )
        finally:
            clip_ocr.release_ocr_slot()

    async def _run_ocr(
        self,
        path: Path,
        template_key: str,
        config: dict[str, Any],
        *,
        source_out: dict[str, Any],
        started: float,
        player_name: str | None,
        slot_held: bool = False,
        start_seconds: float | None = None,
        end_seconds: float | None = None,
        clock_offset_seconds: float = 0.0,
        read_seconds: float | None = None,
        partial_segment: bool = False,
        fill_duration_from_outcome: bool = False,
    ) -> dict[str, Any]:
        options = clip_ocr.OcrOptions(
            backend=self.settings.ocr_backend,
            languages=self.settings.ocr_languages,
            gpu=self.settings.ocr_gpu,
            sample_fps=self.settings.ocr_sample_fps,
            max_seconds=self.settings.ocr_max_seconds,
            start_seconds=start_seconds,
            end_seconds=end_seconds,
            time_offset_seconds=clock_offset_seconds,
            partial_segment=partial_segment,
            read_seconds=read_seconds,
            stable_frames=self.settings.ocr_stable_frames,
        )
        try:
            outcome = await asyncio.to_thread(
                clip_ocr.read_clip_with_local_ocr,
                path,
                template_key,
                player_name=player_name,
                options=options,
                config=config,
                slot_held=slot_held,
            )
        except clip_ocr.OcrError as exc:
            raise ClipError(exc.status_code, exc.code, exc.message) from exc
        except Exception as exc:
            logger.exception("local OCR failed for %s", path)
            raise ClipError(502, "OCR_FAILED", "The local reader could not read this clip. Try a shorter clip or another file.") from exc
        if source_out.get("kind") == "upload":
            if source_out.get("duration_seconds") is None and outcome.duration_seconds:
                source_out["duration_seconds"] = round(float(outcome.duration_seconds), 1)
            if outcome.selected_start_seconds is not None:
                read_start = outcome.read_start_seconds if outcome.read_start_seconds is not None else outcome.selected_start_seconds
                read_end = outcome.read_end_seconds if outcome.read_end_seconds is not None else outcome.selected_end_seconds
                source_out["clip_start_seconds"] = round(float(read_start), 3)
                source_out["clip_end_seconds"] = round(float(read_end), 3)
                source_out["selected_start_seconds"] = round(float(outcome.selected_start_seconds), 3)
                if outcome.selected_end_seconds is not None:
                    source_out["selected_end_seconds"] = round(float(outcome.selected_end_seconds), 3)
                source_out["partial_segment"] = bool(outcome.partial_segment)
        elif (
            source_out.get("duration_seconds") is None
            and outcome.duration_seconds
            and fill_duration_from_outcome
        ):
            # A full URL download gives the full length. A trimmed segment does not, so keep it unknown.
            source_out["duration_seconds"] = round(float(outcome.duration_seconds), 1)
        elif (
            outcome.duration_seconds
            and source_out.get("clip_start_seconds") is not None
            and source_out.get("clip_end_seconds") is not None
        ):
            # URL segment: yt-dlp can overshoot the cut or the video can end early. The OCR read is
            # capped at read_seconds; report the real read end if the file is shorter than planned.
            planned_span = float(source_out["clip_end_seconds"]) - float(source_out["clip_start_seconds"])
            actual_span = float(outcome.duration_seconds)
            if read_seconds is not None:
                actual_span = min(actual_span, float(read_seconds))
            if actual_span < planned_span - 0.25:
                source_out["clip_end_seconds"] = round(float(source_out["clip_start_seconds"]) + actual_span, 3)
        result = normalize_review(
            outcome.raw,
            {
                "reviewed_in_ms": int((time.monotonic() - started) * 1000),
                "model": clip_ocr.model_label(self.settings.ocr_backend),
                "source": source_out,
                "engine": "ocr",
            },
        )
        logger.info(
            "clip review %s: %s -> %s (%s %s) via local OCR in %dms",
            result["review_id"],
            source_out.get("kind"),
            result["game"],
            result["primary"]["label"],
            result["primary"]["value"],
            result["reviewed_in_ms"],
        )
        return result

    async def _generate_from_path(self, path: Path, mime_type: str, display_name: str, prompt: str) -> str:
        file_info = await self.gemini.upload_file(path, mime_type, display_name)
        name = str(file_info.get("name") or "") or None
        try:
            active = await self.gemini.wait_until_active(file_info)
            part: dict[str, Any] = {
                "fileData": {"fileUri": active["uri"], "mimeType": active.get("mimeType") or mime_type},
                "mediaProcessing": "AUTO",
            }
            return await self.gemini.generate(part, prompt)
        finally:
            await self.gemini.delete_file(name)


# ---------------------------------------------------------------------------
# FastAPI routes
# ---------------------------------------------------------------------------
class ClipReviewRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    url: str = Field(min_length=1, max_length=2048, description="Twitch clip, Twitch VOD or YouTube link")
    game_hint: str | None = Field(default=None, max_length=80, description="Optional game name, e.g. 'MLB The Show'")
    player_hint: str | None = Field(default=None, max_length=80, description="Optional gamertag / player name to track")
    engine: str | None = Field(default=None, max_length=16, description="Reader: auto (default), ocr (free local) or gemini")
    start_seconds: int | None = Field(
        default=None,
        ge=0,
        le=86400,
        description="Optional start time in seconds for the free local reader (start of the game part)",
    )
    end_seconds: int | None = Field(
        default=None,
        ge=0,
        le=86400,
        description="Optional stop time in seconds for the free local reader (end of the game part); a part longer than ocr_max_seconds is read from its end",
    )


class SandboxScanRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    url: str = Field(min_length=1, max_length=2048, description="Twitch VOD link for the AI Stream Sandbox Real HUD reader")


def create_clip_router(get_reviewer: Callable[[], ClipReviewer] | None = None) -> APIRouter:
    """Build the /clip-review router. get_reviewer lets tests inject a fake Gemini transport."""
    router = APIRouter(prefix="/clip-review", tags=["clip-review"])
    # Settings (and ai-referee/.env) are read per request, so a new key or model applies on the next call.
    resolve: Callable[[], ClipReviewer] = get_reviewer or (lambda: ClipReviewer(ClipSettings.from_env()))

    @router.get("/health")
    async def clip_review_health() -> dict[str, Any]:
        return resolve().health()

    @router.post("")
    async def clip_review(payload: ClipReviewRequest) -> dict[str, Any]:
        try:
            return await resolve().review_url(
                payload.url,
                game_hint=payload.game_hint,
                player_hint=payload.player_hint,
                engine=payload.engine,
                start_seconds=payload.start_seconds,
                end_seconds=payload.end_seconds,
            )
        except ClipError as exc:
            _http_error(exc)

    @router.post("/sandbox-scan")
    async def clip_review_sandbox_scan(payload: SandboxScanRequest) -> dict[str, Any]:
        """AI Stream Sandbox: read the real BO6 Gun Game kill timeline of one Twitch VOD (local reader)."""
        try:
            return await resolve().scan_sandbox_vod(payload.url)
        except ClipError as exc:
            _http_error(exc)

    @router.post("/upload")
    async def clip_review_upload(request: Request) -> dict[str, Any]:
        reviewer = resolve()
        settings = reviewer.settings
        try:
            filename = _clean_text(unquote(request.headers.get("x-clip-filename") or "upload.mp4"), 160) or "upload.mp4"
            game_hint = unquote(request.headers.get("x-clip-game-hint") or "")
            player_hint = unquote(request.headers.get("x-clip-player-hint") or "")
            engine = unquote(request.headers.get("x-clip-engine") or "auto").strip().lower() or "auto"
            if engine not in CLIP_ENGINES:
                raise ClipError(422, "INVALID_ENGINE", "Reader must be auto, ocr or gemini.")
            raw_start = unquote(request.headers.get("x-clip-start-seconds") or "").strip()
            start_seconds: int | None = None
            if raw_start:
                try:
                    start_seconds = int(raw_start)
                except ValueError as exc:
                    raise ClipError(
                        422, "INVALID_START_TIME", "Start time must be a whole number of seconds (0 or more)."
                    ) from exc
                if start_seconds < 0 or start_seconds > 86400:
                    raise ClipError(
                        422, "INVALID_START_TIME", "Start time must be between 0 and 86400 seconds (24 hours)."
                    )
            raw_end = unquote(request.headers.get("x-clip-end-seconds") or "").strip()
            end_seconds: int | None = None
            if raw_end:
                try:
                    end_seconds = int(raw_end)
                except ValueError as exc:
                    raise ClipError(
                        422, "INVALID_END_TIME", "Stop time must be a whole number of seconds (0 or more)."
                    ) from exc
                if end_seconds < 0 or end_seconds > 86400:
                    raise ClipError(
                        422, "INVALID_END_TIME", "Stop time must be between 0 and 86400 seconds (24 hours)."
                    )
            # Fail before the body streams when no reader can handle this request.
            selected_engine = reviewer.choose_engine(engine, game_hint)
            if selected_engine == "ocr" and (
                (start_seconds is not None and end_seconds is not None and end_seconds <= start_seconds)
                or (end_seconds is not None and end_seconds <= 0)
            ):
                raise ClipError(422, "INVALID_TIME_RANGE", "Stop time must be after the start time.")
            content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
            ext = Path(filename).suffix.lower()
            mime = content_type if content_type in VIDEO_EXT_BY_MIME else VIDEO_MIME_BY_EXT.get(ext)
            if not mime:
                raise ClipError(415, "UNSUPPORTED_VIDEO_TYPE", SUPPORTED_UPLOAD_HINT)
            limit = max(1, settings.upload_limit_mb) * 1024 * 1024
            declared = (request.headers.get("content-length") or "").strip()
            if declared.isdigit() and int(declared) > limit:
                raise ClipError(
                    413,
                    "CLIP_TOO_LARGE",
                    f"That file is larger than the {settings.upload_limit_mb} MB upload limit. Try a shorter clip.",
                )
            with tempfile.TemporaryDirectory(prefix="vanta-upload-") as tmp:
                dest = Path(tmp) / f"upload{VIDEO_EXT_BY_MIME.get(mime, '.mp4')}"
                total = 0
                with dest.open("wb") as handle:
                    async for chunk in request.stream():
                        if not chunk:
                            continue
                        total += len(chunk)
                        if total > limit:
                            raise ClipError(
                                413,
                                "CLIP_TOO_LARGE",
                                f"That file is larger than the {settings.upload_limit_mb} MB upload limit. Try a shorter clip.",
                            )
                        handle.write(chunk)
                if total == 0:
                    raise ClipError(422, "CLIP_EMPTY", "The uploaded video file is empty.")
                return await reviewer.review_file(
                    dest,
                    mime,
                    filename,
                    game_hint=game_hint,
                    player_hint=player_hint,
                    engine=engine,
                    start_seconds=start_seconds,
                    end_seconds=end_seconds,
                )
        except ClipError as exc:
            _http_error(exc)

    return router


def create_clip_app(
    get_reviewer: Callable[[], ClipReviewer] | None = None,
    *,
    require_worker_secret: bool = False,
) -> FastAPI:
    app = FastAPI(
        title="VANTA AI Clip Review",
        version="1.0.0",
        description=(
            "Reads one Twitch clip, Twitch VOD, Twitch live channel, YouTube link or uploaded video with the "
            "free local OCR reader (no API key) or Gemini video understanding, and returns the tracked player's stats as JSON."
        ),
    )
    app.include_router(create_clip_router(get_reviewer))
    if require_worker_secret:
        @app.middleware("http")
        async def require_clip_worker_secret(request: Request, call_next):
            """Standalone deployment guard: same shared secret as the main worker."""
            if request.method == "OPTIONS":
                return await call_next(request)
            secret = (os.environ.get("AI_WORKER_SECRET") or "").strip()
            if not secret:
                return JSONResponse(
                    status_code=503,
                    content={"detail": {"error": "WORKER_SECRET_NOT_CONFIGURED", "message": "Set AI_WORKER_SECRET in .env."}},
                )
            provided = (request.headers.get("X-VANTA-WORKER-SECRET") or "").strip()
            if not hmac.compare_digest(provided, secret):
                return JSONResponse(
                    status_code=401,
                    content={"detail": {"error": "UNAUTHORIZED", "message": "Missing or invalid X-VANTA-WORKER-SECRET header."}},
                )
            return await call_next(request)

    return app


# Mounted by main.py as `from clip_review import router as clip_review_router`;
# main.create_app() enforces X-VANTA-WORKER-SECRET for the mounted router.
router = create_clip_router()

# Standalone entrypoint: uvicorn clip_review:app --host 0.0.0.0 --port 8000
# (protected by the same X-VANTA-WORKER-SECRET / AI_WORKER_SECRET guard).
app = create_clip_app(require_worker_secret=True)
