"""Twitch authentication placeholder.

The referee works without Twitch API keys: when ``TWITCH_CLIENT_ID`` and
``TWITCH_CLIENT_SECRET`` are not set, the three public functions return stable
mock values.  When you later add official credentials to the environment, the
same functions switch to Twitch Helix calls without any caller changes.

Stream playback itself uses Streamlink, so no Twitch developer keys are needed
for the core capture path.
"""

from __future__ import annotations

import os
import re
import threading
import time
from typing import Any
from urllib.parse import urlparse

import httpx

HELIX_BASE = "https://api.twitch.tv/helix"
OAUTH_URL = "https://id.twitch.tv/oauth2/token"

_CHANNEL_RE = re.compile(r"^[A-Za-z0-9_]{1,25}$")
_RESERVED_PATHS = {
    "videos",
    "directory",
    "settings",
    "login",
    "signup",
    "search",
    "downloads",
    "jobs",
    "turbo",
    "subscriptions",
    "inventory",
    "wallet",
    "drops",
    "p",
}

_token_cache: dict[str, tuple[str, float]] = {}
_token_lock = threading.RLock()


class TwitchAuthError(RuntimeError):
    """Raised when real Twitch credentials are configured but a Helix call fails."""


def extract_channel(url_or_login: str) -> str | None:
    """Return a Twitch login name from a public URL or bare login.

    Accepts ``https://www.twitch.tv/name``, ``twitch.tv/name``, and ``name``.
    Returns ``None`` for invalid or non-channel URLs.
    """
    if not url_or_login or not isinstance(url_or_login, str):
        return None
    value = url_or_login.strip()
    if not value:
        return None
    if "://" in value or "/" in value:
        parsed = urlparse(value if "://" in value else f"https://{value}")
        host = (parsed.hostname or "").lower()
        if host not in {"twitch.tv", "www.twitch.tv", "m.twitch.tv"}:
            return None
        parts = [part for part in parsed.path.split("/") if part]
        if not parts:
            return None
        channel = parts[0]
        if channel.lower() in _RESERVED_PATHS:
            return None
        return channel if _CHANNEL_RE.match(channel) else None
    return value if _CHANNEL_RE.match(value) else None


def normalize_twitch_url(url_or_login: str) -> str | None:
    """Return the canonical public Twitch channel URL, or None if invalid."""
    channel = extract_channel(url_or_login)
    return f"https://www.twitch.tv/{channel}" if channel else None


def _credentials() -> tuple[str | None, str | None]:
    return os.environ.get("TWITCH_CLIENT_ID"), os.environ.get("TWITCH_CLIENT_SECRET")


def credentials_configured() -> bool:
    client_id, client_secret = _credentials()
    return bool(client_id and client_secret)


def _mock_user(channel: str) -> dict[str, Any]:
    login = channel.lower()
    return {
        "id": f"mock-{login}",
        "login": login,
        "display_name": channel,
        "profile_image_url": "",
        "mock": True,
        "source": "mock",
    }


def _token_cache_key(client_id: str, client_secret: str) -> str:
    return f"{client_id}:{client_secret[:8]}"


def invalidate_app_token(client_id: str | None = None, client_secret: str | None = None) -> None:
    """Drop cached OAuth app token(s), e.g. after a Helix HTTP 401 response."""
    with _token_lock:
        if client_id is None:
            _token_cache.clear()
            return
        if client_secret is None:
            for key in [k for k in _token_cache if k.startswith(f"{client_id}:")]:
                _token_cache.pop(key, None)
            return
        _token_cache.pop(_token_cache_key(client_id, client_secret), None)


def _app_token(client_id: str, client_secret: str, *, force_refresh: bool = False) -> str:
    """Return a cached Twitch App Access Token, refreshing on expiry or force."""
    cache_key = _token_cache_key(client_id, client_secret)
    with _token_lock:
        cached = _token_cache.get(cache_key)
        if not force_refresh and cached and cached[1] > time.time() + 30:
            return cached[0]
        try:
            response = httpx.post(
                OAUTH_URL,
                params={
                    "client_id": client_id,
                    "client_secret": client_secret,
                    "grant_type": "client_credentials",
                },
                timeout=10.0,
            )
            response.raise_for_status()
            data = response.json()
            token = str(data["access_token"])
            expires_in = float(data.get("expires_in", 3600))
        except Exception as exc:  # pragma: no cover - requires live credentials
            raise TwitchAuthError(f"Twitch app token request failed: {exc}") from exc
        _token_cache[cache_key] = (token, time.time() + expires_in)
        return token


def _helix_get(path: str, params: dict[str, Any], client_id: str, client_secret: str) -> dict[str, Any]:
    """GET a Helix path with cached app token and one automatic refresh on 401."""
    token = _app_token(client_id, client_secret)
    for attempt in range(2):
        if attempt == 1:
            invalidate_app_token(client_id, client_secret)
            token = _app_token(client_id, client_secret, force_refresh=True)
        try:
            response = httpx.get(
                f"{HELIX_BASE}{path}",
                params=params,
                headers={"Client-Id": client_id, "Authorization": f"Bearer {token}"},
                timeout=10.0,
            )
        except Exception as exc:  # pragma: no cover - requires live credentials
            raise TwitchAuthError(f"Twitch Helix request failed: {exc}") from exc
        if response.status_code == 401 and attempt == 0:
            continue
        try:
            response.raise_for_status()
            return response.json()
        except Exception as exc:  # pragma: no cover - requires live credentials
            raise TwitchAuthError(f"Twitch Helix request failed: {exc}") from exc
    raise TwitchAuthError("Twitch Helix request failed after token refresh")


def get_twitch_user(channel: str) -> dict[str, Any]:
    """Look up a Twitch user.

    Mock mode (no credentials): returns a deterministic mock profile.
    Live mode: calls ``GET /helix/users?login=...`` with app credentials.
    """
    login = extract_channel(channel)
    if not login:
        return {"error": "INVALID_CHANNEL", "mock": not credentials_configured(), "channel": channel}
    client_id, client_secret = _credentials()
    if not client_id or not client_secret:
        return _mock_user(login)
    data = _helix_get("/users", {"login": login.lower()}, client_id, client_secret)
    users = data.get("data") or []
    if not users:
        return {
            "id": None,
            "login": login.lower(),
            "display_name": login,
            "profile_image_url": "",
            "mock": False,
            "source": "twitch_helix",
            "error": "USER_NOT_FOUND",
        }
    user = users[0]
    return {
        "id": user.get("id"),
        "login": user.get("login"),
        "display_name": user.get("display_name"),
        "profile_image_url": user.get("profile_image_url", ""),
        "mock": False,
        "source": "twitch_helix",
    }


def verify_streamer_live(channel: str) -> dict[str, Any]:
    """Check whether a Twitch channel is live.

    Mock mode: returns ``is_live: True`` with sample metadata.
    Live mode: calls ``GET /helix/streams?user_login=...``.
    """
    login = extract_channel(channel)
    if not login:
        return {
            "channel": channel,
            "is_live": False,
            "title": None,
            "viewer_count": None,
            "started_at": None,
            "mock": not credentials_configured(),
            "error": "INVALID_CHANNEL",
        }
    client_id, client_secret = _credentials()
    if not client_id or not client_secret:
        return {
            "channel": login,
            "is_live": True,
            "title": "Mock live stream (Twitch credentials not configured)",
            "viewer_count": 1,
            "started_at": None,
            "mock": True,
            "source": "mock",
        }
    data = _helix_get("/streams", {"user_login": login.lower()}, client_id, client_secret)
    streams = data.get("data") or []
    if not streams:
        return {
            "channel": login,
            "is_live": False,
            "title": None,
            "viewer_count": None,
            "started_at": None,
            "mock": False,
            "source": "twitch_helix",
        }
    stream = streams[0]
    return {
        "channel": login,
        "is_live": True,
        "title": stream.get("title"),
        "viewer_count": stream.get("viewer_count"),
        "started_at": stream.get("started_at"),
        "mock": False,
        "source": "twitch_helix",
    }


def check_vod_enabled(channel: str) -> dict[str, Any]:
    """Check whether recent archived VODs are available for a channel.

    Mock mode: returns ``vod_enabled: True``.
    Live mode: Twitch Helix does not expose the "Store past broadcasts"
    setting directly, so this checks the newest archive video and reports it
    as a best-effort signal.
    """
    login = extract_channel(channel)
    if not login:
        return {"channel": channel, "vod_enabled": False, "mock": not credentials_configured(), "error": "INVALID_CHANNEL"}
    client_id, client_secret = _credentials()
    if not client_id or not client_secret:
        return {
            "channel": login,
            "vod_enabled": True,
            "recent_archive_found": True,
            "mock": True,
            "source": "mock",
            "note": "Placeholder mock; add Twitch credentials to query Helix.",
        }
    user = get_twitch_user(login)
    user_id = user.get("id")
    if not user_id:
        return {
            "channel": login,
            "vod_enabled": False,
            "recent_archive_found": False,
            "mock": False,
            "source": "twitch_helix",
            "error": "USER_NOT_FOUND",
        }
    data = _helix_get(
        "/videos",
        {"user_id": user_id, "type": "archive", "first": 1, "sort": "time"},
        client_id,
        client_secret,
    )
    videos = data.get("data") or []
    return {
        "channel": login,
        "vod_enabled": bool(videos),
        "recent_archive_found": bool(videos),
        "latest_video_id": videos[0].get("id") if videos else None,
        "mock": False,
        "source": "twitch_helix",
        "note": "Helix has no direct VOD-setting flag; this checks the latest archived video.",
    }
