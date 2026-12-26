"""Module A gatekeeper tests: Helix, Streamlink/FFprobe thresholds, HUD check, markers, endpoints.

Runs without ai-referee's heavy CV dependencies:
    cd ai-referee && pytest --noconftest tests/test_gatekeeper.py -q
All Twitch / Streamlink / FFprobe / OCR calls are replaced by in-test fakes.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from gatekeeper import (  # noqa: E402
    ALLOWED_QUALITY_TIERS,
    MIN_BITRATE_KBPS,
    GatekeeperConfig,
    GatekeeperService,
    HelixClient,
    HelixError,
    HudCheckUnavailable,
    HudChecker,
    MarkerRequest,
    PreflightRequest,
    StreamQualityError,
    StreamQualityProbe,
    choose_streamlink_quality,
    classify_quality,
    evaluate_hud_texts,
    evaluate_quality_sample,
    evaluate_vod,
    gamertag_similarity,
    get_gatekeeper_service,
    parse_ffprobe_sample,
    parse_fps,
    parse_twitch_ts,
    parse_user_token_map,
    router,
)
from twitch_auth import HELIX_BASE, OAUTH_URL  # noqa: E402

STARTED_AT = "2026-12-25T01:00:00Z"


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------
class FakeResponse:
    def __init__(self, status_code: int, payload: object | None = None) -> None:
        self.status_code = status_code
        self._payload = payload

    def json(self) -> object:
        if self._payload is None:
            raise ValueError("no json body")
        return self._payload


class FakeHttp:
    def __init__(self, handler) -> None:
        self.handler = handler
        self.calls: list[dict] = []

    def request(self, method, url, params=None, headers=None, json=None, timeout=None):
        call = {"method": method, "url": url, "params": params or {}, "headers": headers or {}}
        self.calls.append(call)
        return self.handler(method, url, params or {}, headers or {})


def token_then(handler):
    """Wrap a handler with the client-credentials token endpoint."""

    def wrapped(method, url, params, headers):
        if url == OAUTH_URL:
            return FakeResponse(200, {"access_token": "app-token", "expires_in": 3600})
        return handler(method, url, params, headers)

    return wrapped


def live_stream_payload() -> dict:
    return {
        "data": [
            {
                "id": "stream-1",
                "user_id": "42",
                "user_login": "novastriker",
                "user_name": "NovaStriker",
                "type": "live",
                "started_at": STARTED_AT,
                "title": "Ranked grind",
                "game_name": "Call of Duty",
                "game_id": "509658",
                "language": "en",
                "viewer_count": 12,
            }
        ]
    }


_DEFAULT = object()


class FakeHelix:
    def __init__(
        self,
        *,
        user: dict | None | object = _DEFAULT,
        stream: dict | None = None,
        vod: dict | None = None,
        clip: dict | Exception | None = None,
        user_access_token: str | None = "env-user-token",
        user_access_tokens: dict[str, str] | None = None,
        user_error: Exception | None = None,
        marker_error: Exception | None = None,
        marker: dict | None = None,
    ) -> None:
        self.client_id = "client-id"
        self.client_secret = "client-secret"
        self.user_access_token = user_access_token
        self.user_access_tokens = {
            str(login).strip().lower(): str(token).strip() for login, token in (user_access_tokens or {}).items()
        }
        self.calls: list[tuple] = []
        self.user = (
            {
                "id": "42",
                "login": "novastriker",
                "display_name": "NovaStriker",
                "broadcaster_type": "affiliate",
            }
            if user is _DEFAULT
            else user
        )
        self.stream = stream
        self.vod = vod
        self.clip = clip
        self.user_error = user_error
        self.marker_error = marker_error
        self.marker = marker

    def token_for_channel(self, channel: str) -> str | None:
        login = str(channel or "").strip().lower()
        return self.user_access_tokens.get(login) or self.user_access_token

    def get_user(self, login: str):
        self.calls.append(("get_user", login))
        if self.user_error:
            raise self.user_error
        return dict(self.user) if self.user else None

    def get_stream(self, login: str):
        self.calls.append(("get_stream", login))
        if self.stream is _DEFAULT:
            return live_stream_payload()["data"][0]
        return dict(self.stream) if self.stream else None

    def get_latest_archive_vod(self, user_id: str):
        self.calls.append(("get_latest_archive_vod", user_id))
        if self.vod is _DEFAULT:
            return {
                "id": "vod-1",
                "url": "https://www.twitch.tv/videos/vod-1",
                "title": "Ranked grind",
                "created_at": "2026-12-25T01:00:30Z",
                "duration": "1h2m",
                "viewable": "public",
            }
        return dict(self.vod) if self.vod else None

    def create_clip(self, broadcaster_id: str):
        self.calls.append(("create_clip", broadcaster_id))
        if self.clip is _DEFAULT:
            return {
                "clip_id": "ClipABC",
                "clip_url": "https://clips.twitch.tv/ClipABC",
                "edit_url": "https://clips.twitch.tv/ClipABC/edit",
                "status_code": 202,
            }
        if isinstance(self.clip, Exception):
            raise self.clip
        return dict(self.clip) if self.clip else {}

    def create_stream_marker(self, user_id, description, duration_seconds=None, *, user_access_token=None):
        token = (user_access_token or self.user_access_token or "").strip()
        self.calls.append(("create_stream_marker", user_id, description, duration_seconds, token))
        if self.marker_error:
            raise self.marker_error
        if not token:
            raise HelixError(
                "A Twitch user access token is required to create stream markers. Set TWITCH_USER_ACCESS_TOKEN.",
                code="user_token_missing",
            )
        if self.marker is not None:
            return dict(self.marker)
        return {
            "marker_id": "marker-1",
            "created_at": "2026-12-25T01:00:05Z",
            "description": description,
            "position_seconds": 12,
            "status_code": 200,
        }


def make_sample(*, width=1280, height=720, fps=60.0, kbps=5000.0, sample_seconds=5.0) -> dict:
    return {
        "width": width,
        "height": height,
        "fps": fps,
        "packets": 300,
        "sample_seconds": sample_seconds,
        "total_bytes": int(kbps * 1000 * sample_seconds / 8),
        "bitrate_kbps": kbps,
    }


class FakeProbe:
    def __init__(
        self,
        *,
        qualities=("1080p60", "720p60", "720p", "480p", "audio_only"),
        sample: dict | None = None,
        list_error: Exception | None = None,
        resolve_error: Exception | None = None,
        sample_error: Exception | None = None,
    ) -> None:
        self.qualities = list(qualities)
        self.sample_data = sample or make_sample()
        self.list_error = list_error
        self.resolve_error = resolve_error
        self.sample_error = sample_error
        self.calls: list[tuple] = []

    def list_qualities(self, channel_url: str):
        self.calls.append(("list_qualities", channel_url))
        if self.list_error:
            raise self.list_error
        return list(self.qualities)

    def choose_quality(self, qualities):
        chosen = choose_streamlink_quality(qualities)
        self.calls.append(("choose_quality", chosen[0], chosen[1]))
        return chosen

    def resolve_hls_url(self, channel_url: str, quality_key: str):
        self.calls.append(("resolve_hls_url", channel_url, quality_key))
        if self.resolve_error:
            raise self.resolve_error
        return f"https://video-weaver.example/hls/{quality_key}.m3u8"

    def sample(self, hls_url: str):
        self.calls.append(("sample", hls_url))
        if self.sample_error:
            raise self.sample_error
        return dict(self.sample_data)


def make_hud(texts: list[str] | None = None, *, error: Exception | None = None) -> HudChecker:
    """HudChecker with an injected frame reader and OCR reader (no cv2 / easyocr needed)."""
    frames = ["frame-1", "frame-2"]

    def frame_reader(url: str, count: int):
        return list(frames)

    def ocr_reader(frame, region):
        if error:
            raise error
        return " | ".join(texts or [])

    return HudChecker(GatekeeperConfig(hud_frames=2), frame_reader=frame_reader, ocr_region_reader=ocr_reader)


def make_service(
    *,
    helix: FakeHelix | None = None,
    probe: FakeProbe | None = None,
    hud: HudChecker | None = None,
    config: GatekeeperConfig | None = None,
) -> GatekeeperService:
    config = config or GatekeeperConfig(
        twitch_client_id="client-id",
        twitch_client_secret="client-secret",
        twitch_user_access_token="env-user-token",
        hud_frames=2,
    )
    return GatekeeperService(
        config,
        helix=helix or FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT),
        quality_probe=probe or FakeProbe(),
        hud_checker=hud or make_hud(["NovaStriker#1234"]),
    )


# ---------------------------------------------------------------------------
# Config + health
# ---------------------------------------------------------------------------
def test_default_config_thresholds_and_qualities():
    config = GatekeeperConfig()
    assert config.thresholds() == {"720p30": 2500.0, "720p60": 4500.0, "1080p60": 6000.0}
    assert ALLOWED_QUALITY_TIERS == ("1080p60", "720p60", "720p30")
    assert MIN_BITRATE_KBPS["1080p60"] == 6000.0
    assert config.vod_tolerance_seconds == 120.0
    assert config.sample_seconds == 5.0


def test_config_from_env(monkeypatch):
    monkeypatch.setenv("TWITCH_CLIENT_ID", "  cid  ")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "csec")
    monkeypatch.setenv("TWITCH_USER_ACCESS_TOKEN", "utok")
    monkeypatch.setenv("STREAMLINK_BIN", "/opt/streamlink")
    monkeypatch.setenv("FFPROBE_BIN", "/opt/ffprobe")
    monkeypatch.setenv("GATEKEEPER_MIN_720P60_KBPS", "4700")
    monkeypatch.setenv("GATEKEEPER_HUD_FRAMES", "4")
    monkeypatch.setenv("GATEKEEPER_VOD_TOLERANCE_SECONDS", "90")
    monkeypatch.setenv("TWITCH_USER_ACCESS_TOKENS", '{"Rival": "tok-rival", "other": ""}')
    config = GatekeeperConfig.from_env()
    assert config.twitch_user_access_tokens == {"rival": "tok-rival"}
    assert config.twitch_client_id == "cid"
    assert config.twitch_client_secret == "csec"
    assert config.twitch_user_access_token == "utok"
    assert config.streamlink_bin == "/opt/streamlink"
    assert config.ffprobe_bin == "/opt/ffprobe"
    assert config.min_720p60_kbps == 4700.0
    assert config.hud_frames == 4
    assert config.vod_tolerance_seconds == 90.0


def test_parse_user_token_map():
    assert parse_user_token_map('{"PlayerOne": "t1", "playertwo": "t2"}') == {"playerone": "t1", "playertwo": "t2"}
    assert parse_user_token_map("not-json") == {}
    assert parse_user_token_map('[1, 2]') == {}
    assert parse_user_token_map(None) == {}


def test_helix_token_for_channel_prefers_channel_token():
    client = HelixClient(
        "cid",
        "csec",
        "global-token",
        user_access_tokens={"Rival": "rival-token"},
    )
    assert client.token_for_channel("rival") == "rival-token"
    assert client.token_for_channel("https://www.twitch.tv/Rival") == "rival-token"
    assert client.token_for_channel("novastriker") == "global-token"
    no_default = HelixClient("cid", "csec", None, user_access_tokens={"rival": "rival-token"})
    assert no_default.token_for_channel("rival") == "rival-token"
    assert no_default.token_for_channel("novastriker") is None


def test_health_reports_configuration_without_secrets():
    config = GatekeeperConfig(
        twitch_client_id="cid",
        twitch_client_secret="super-secret",
        twitch_user_access_token="user-secret-token",
        streamlink_bin="definitely-not-a-real-streamlink-binary",
        ffprobe_bin="definitely-not-a-real-ffprobe-binary",
        ffmpeg_bin="definitely-not-a-real-ffmpeg-binary",
    )
    service = make_service(config=config)
    health = service.health()
    assert health["status"] == "ok"
    assert health["service"] == "gatekeeper"
    assert health["helix_configured"] is True
    assert health["user_token_configured"] is True
    assert health["streamlink_available"] is False
    assert health["ffprobe_available"] is False
    assert health["allowed_qualities"] == ["1080p60", "720p60", "720p30"]
    assert health["min_bitrate_kbps"] == {"720p30": 2500.0, "720p60": 4500.0, "1080p60": 6000.0}
    assert health["endpoints"]["preflight"] == "POST /gatekeeper/preflight"
    text = str(health)
    assert "super-secret" not in text
    assert "user-secret-token" not in text


# ---------------------------------------------------------------------------
# Helix client (real API only, no mock mode)
# ---------------------------------------------------------------------------
def test_helix_without_credentials_fails_clearly():
    client = HelixClient(None, None)
    with pytest.raises(HelixError) as excinfo:
        client.get_user("novastriker")
    assert excinfo.value.code == "helix_not_configured"
    assert "TWITCH_CLIENT_ID" in str(excinfo.value)
    with pytest.raises(HelixError) as excinfo:
        client.get_stream("novastriker")
    assert excinfo.value.code == "helix_not_configured"


def test_helix_marker_requires_user_token():
    client = HelixClient("cid", "csec", None)
    with pytest.raises(HelixError) as excinfo:
        client.create_stream_marker("42", "VANTA match start")
    assert excinfo.value.code == "user_token_missing"
    assert "channel:manage:broadcast" in str(excinfo.value)


def test_helix_live_vod_clip_flow_uses_real_endpoints_and_app_token_once():
    def handler(method, url, params, headers):
        assert headers["Client-Id"] == "cid"
        assert headers["Authorization"] == "Bearer app-token"
        if url == f"{HELIX_BASE}/users":
            assert params == {"login": "novastriker"}
            return FakeResponse(200, {"data": [{"id": "42", "login": "novastriker", "display_name": "NovaStriker"}]})
        if url == f"{HELIX_BASE}/streams":
            assert params == {"user_login": "novastriker"}
            return FakeResponse(200, live_stream_payload())
        if url == f"{HELIX_BASE}/videos":
            assert params == {"user_id": "42", "type": "archive", "first": 1, "sort": "time"}
            return FakeResponse(200, {"data": [{"id": "vod-1", "created_at": "2026-12-25T01:00:30Z"}]})
        if url == f"{HELIX_BASE}/clips":
            assert method == "POST"
            assert params == {"broadcaster_id": "42"}
            return FakeResponse(202, {"data": [{"id": "ClipABC", "edit_url": "https://clips.twitch.tv/ClipABC/edit"}]})
        raise AssertionError(f"unexpected call {method} {url}")

    http = FakeHttp(token_then(handler))
    client = HelixClient("cid", "csec", http_client=http)
    user = client.get_user("novastriker")
    stream = client.get_stream("novastriker")
    vod = client.get_latest_archive_vod("42")
    clip = client.create_clip("42")

    assert user["id"] == "42"
    assert stream["type"] == "live"
    assert stream["started_at"] == STARTED_AT
    assert vod["id"] == "vod-1"
    assert clip == {
        "clip_id": "ClipABC",
        "clip_url": "https://clips.twitch.tv/ClipABC",
        "edit_url": "https://clips.twitch.tv/ClipABC/edit",
        "status_code": 202,
    }
    token_calls = [call for call in http.calls if call["url"] == OAUTH_URL]
    assert len(token_calls) == 1
    assert token_calls[0]["params"]["grant_type"] == "client_credentials"


def test_helix_stream_offline_returns_none():
    http = FakeHttp(token_then(lambda m, u, p, h: FakeResponse(200, {"data": []})))
    client = HelixClient("cid", "csec", http_client=http)
    assert client.get_stream("novastriker") is None
    assert client.get_latest_archive_vod("42") is None


@pytest.mark.parametrize("status", [403, 404])
def test_helix_clip_403_404_maps_to_clips_disabled(status):
    def handler(method, url, params, headers):
        if url == f"{HELIX_BASE}/clips":
            return FakeResponse(status, {"message": "broadcaster has not enabled clips"})
        raise AssertionError(url)

    client = HelixClient("cid", "csec", http_client=FakeHttp(token_then(handler)))
    with pytest.raises(HelixError) as excinfo:
        client.create_clip("42")
    error = excinfo.value
    assert error.code == "clips_disabled"
    assert error.status_code == status
    assert "enable Clips" in str(error)
    assert "Creator Dashboard" in str(error)


def test_helix_clip_only_passes_on_202():
    def handler(method, url, params, headers):
        if url == f"{HELIX_BASE}/clips":
            return FakeResponse(200, {"data": [{"id": "ClipABC"}]})
        raise AssertionError(url)

    client = HelixClient("cid", "csec", http_client=FakeHttp(token_then(handler)))
    with pytest.raises(HelixError) as excinfo:
        client.create_clip("42")
    assert excinfo.value.status_code == 200
    assert excinfo.value.code == "clips_disabled"


def test_helix_marker_uses_user_token_and_parameters():
    def handler(method, url, params, headers):
        if url == f"{HELIX_BASE}/users":
            assert headers["Authorization"] == "Bearer app-token"
            return FakeResponse(200, {"data": [{"id": "42", "login": "novastriker"}]})
        if url == f"{HELIX_BASE}/streams/markers":
            assert method == "POST"
            assert headers["Authorization"] == "Bearer user-token-xyz"
            assert params == {"user_id": "42", "description": "VANTA match end", "duration": "1520"}
            return FakeResponse(
                200,
                {"data": [{"id": "mk-1", "created_at": "2026-12-25T01:25:20Z", "description": "VANTA match end", "position_seconds": 1520}]},
            )
        raise AssertionError(f"unexpected call {url}")

    http = FakeHttp(token_then(handler))
    client = HelixClient("cid", "csec", "user-token-xyz", http_client=http)
    marker = client.create_stream_marker("42", "VANTA match end", 1520)
    assert marker == {
        "marker_id": "mk-1",
        "created_at": "2026-12-25T01:25:20Z",
        "description": "VANTA match end",
        "position_seconds": 1520,
        "status_code": 200,
    }
    token_calls = [call for call in http.calls if call["url"] == OAUTH_URL]
    assert len(token_calls) == 0  # the marker call used the user token, so no app token was requested


# ---------------------------------------------------------------------------
# Streamlink + FFprobe quality checks
# ---------------------------------------------------------------------------
def test_choose_streamlink_quality_locks_to_allowed_tiers_only():
    assert choose_streamlink_quality(["audio_only", "480p", "360p", "720p", "720p60", "1080p60"]) == ("1080p60", "1080p60")
    assert choose_streamlink_quality(["480p", "720p", "720p60"]) == ("720p60", "720p60")
    assert choose_streamlink_quality(["480p", "360p", "720p"]) == ("720p", "720p30")
    assert choose_streamlink_quality(["720p30"]) == ("720p30", "720p30")
    with pytest.raises(StreamQualityError) as excinfo:
        choose_streamlink_quality(["audio_only", "480p", "360p", "160p"])
    message = str(excinfo.value)
    assert "480p" in message and "never falls back" in message
    for bad in ("480p", "360p", "160p", "audio_only", "1080p", "900p60", "480p60"):
        with pytest.raises(StreamQualityError):
            choose_streamlink_quality([bad])


def test_parse_fps_and_timestamps():
    assert parse_fps("60/1") == 60.0
    assert parse_fps("30000/1001") == pytest.approx(29.97, abs=0.01)
    assert parse_fps("0/0") is None
    assert parse_fps("") is None
    assert parse_fps("60") == 60.0
    parsed = parse_twitch_ts("2026-12-25T01:00:00Z")
    assert parsed is not None and parsed.isoformat() == "2026-12-25T01:00:00+00:00"
    assert parse_twitch_ts("2026-12-25T02:00:00+01:00") == parsed
    assert parse_twitch_ts("not-a-date") is None
    assert parse_twitch_ts(None) is None


def test_ffprobe_sample_bitrate_from_packets():
    payload = {
        "streams": [{"width": 1280, "height": 720, "avg_frame_rate": "30/1", "r_frame_rate": "30/1"}],
        # 5 packets x 1.0 s x 312500 bytes = 1,562,500 bytes over 5 s = 2,500 kbps exactly.
        "packets": [{"size": 312500, "duration_time": "1.000000"} for _ in range(5)],
    }
    sample = parse_ffprobe_sample(payload, 5.0)
    assert sample["width"] == 1280
    assert sample["height"] == 720
    assert sample["fps"] == 30.0
    assert sample["packets"] == 5
    assert sample["sample_seconds"] == pytest.approx(5.0, abs=0.01)
    assert sample["bitrate_kbps"] == pytest.approx(2500.0, abs=0.2)


def test_ffprobe_sample_uses_fps_when_packet_durations_are_missing():
    payload = {
        "streams": [{"width": 1920, "height": 1080, "r_frame_rate": "60000/1001"}],
        "packets": [{"size": 50000} for _ in range(300)],
    }
    sample = parse_ffprobe_sample(payload, 5.0)
    assert sample["fps"] == pytest.approx(59.94, abs=0.01)
    assert sample["sample_seconds"] == pytest.approx(300 / (60000 / 1001), abs=0.05)
    assert sample["bitrate_kbps"] > 6000


def test_classify_quality_tiers():
    assert classify_quality(1920, 1080, 60)[0] == "1080p60"
    assert classify_quality(1280, 720, 60)[0] == "720p60"
    assert classify_quality(1280, 720, 30)[0] == "720p30"
    assert classify_quality(1920, 1080, 30) == (None, "fps_not_allowed")
    assert classify_quality(1280, 720, None) == (None, "fps_unknown")
    assert classify_quality(854, 480, 30) == (None, "low_resolution")
    assert classify_quality(640, 360, 30) == (None, "low_resolution")
    assert classify_quality(1664, 936, 60) == (None, "resolution_not_allowed")
    assert classify_quality(0, 0, 60) == (None, "resolution_unknown")


def test_quality_thresholds_720p30():
    passing = evaluate_quality_sample(make_sample(width=1280, height=720, fps=30.0, kbps=2500.0))
    assert passing["passed"] is True and passing["tier"] == "720p30"
    assert passing["required_kbps"] == 2500.0
    failing = evaluate_quality_sample(make_sample(width=1280, height=720, fps=30.0, kbps=2499.9))
    assert failing["passed"] is False and failing["code"] == "bitrate_too_low"
    assert failing["required_kbps"] == 2500.0
    assert "2500" in failing["message"]


def test_quality_thresholds_720p60():
    passing = evaluate_quality_sample(make_sample(width=1280, height=720, fps=59.94, kbps=4500.0))
    assert passing["passed"] is True and passing["tier"] == "720p60"
    failing = evaluate_quality_sample(make_sample(width=1280, height=720, fps=60.0, kbps=4499.0))
    assert failing["passed"] is False and failing["code"] == "bitrate_too_low"
    assert failing["required_kbps"] == 4500.0


def test_quality_thresholds_1080p60():
    passing = evaluate_quality_sample(make_sample(width=1920, height=1080, fps=60.0, kbps=6000.0))
    assert passing["passed"] is True and passing["tier"] == "1080p60"
    failing = evaluate_quality_sample(make_sample(width=1920, height=1080, fps=60.0, kbps=5999.0))
    assert failing["passed"] is False and failing["code"] == "bitrate_too_low"
    assert failing["required_kbps"] == 6000.0


def test_quality_rejects_low_resolution_and_unsupported_fps():
    low = evaluate_quality_sample(make_sample(width=854, height=480, fps=30.0, kbps=12000.0))
    assert low["passed"] is False and low["code"] == "low_resolution"
    assert "480p or lower is never allowed" in low["message"]
    wrong_fps = evaluate_quality_sample(make_sample(width=1920, height=1080, fps=30.0, kbps=12000.0))
    assert wrong_fps["passed"] is False and wrong_fps["code"] == "fps_not_allowed"
    assert wrong_fps["required_kbps"] is None
    unknown_fps = evaluate_quality_sample(make_sample(width=1280, height=720, fps=None, kbps=12000.0))
    assert unknown_fps["passed"] is False and unknown_fps["code"] == "fps_unknown"


def test_stream_quality_probe_commands_and_parsing():
    commands: list[list[str]] = []

    def runner(args, timeout):
        from gatekeeper import CommandResult

        commands.append(list(args))
        if "--json" in args:
            return CommandResult(0, '{"streams": {"1080p60": {}, "720p60": {}, "480p": {}, "audio_only": {}}}', "")
        if "--stream-url" in args:
            return CommandResult(0, "https://video-weaver.example/hls/720p60.m3u8\n", "")
        # ffprobe
        payload = {
            "streams": [{"width": 1280, "height": 720, "avg_frame_rate": "60/1", "r_frame_rate": "60/1"}],
            "packets": [{"size": 312500 / 1.0, "duration_time": "1.0"} for _ in range(5)],
        }
        import json

        return CommandResult(0, json.dumps(payload), "")

    config = GatekeeperConfig(streamlink_bin="streamlink", ffprobe_bin="ffprobe", sample_seconds=5.0, command_timeout_seconds=20.0)
    probe = StreamQualityProbe(config, runner=runner)
    qualities = probe.list_qualities("https://www.twitch.tv/novastriker")
    assert qualities == ["1080p60", "720p60", "480p", "audio_only"]
    quality_key, tier = probe.choose_quality(qualities)
    assert (quality_key, tier) == ("1080p60", "1080p60")
    url = probe.resolve_hls_url("https://www.twitch.tv/novastriker", quality_key)
    assert url == "https://video-weaver.example/hls/720p60.m3u8"
    sample = probe.sample(url)
    verdict = evaluate_quality_sample(sample, config.thresholds())

    assert commands[0] == ["streamlink", "--json", "https://www.twitch.tv/novastriker"]
    assert commands[1] == ["streamlink", "--stream-url", "https://www.twitch.tv/novastriker", "1080p60"]
    assert commands[2][0] == "ffprobe"
    assert "-read_intervals" in commands[2] and commands[2][commands[2].index("-read_intervals") + 1] == "%+5"
    assert "--stream-url" in commands[1]
    assert sample["width"] == 1280 and sample["height"] == 720 and sample["fps"] == 60.0
    assert sample["bitrate_kbps"] == pytest.approx(2500.0, abs=0.2)
    assert verdict["passed"] is False and verdict["tier"] == "720p60" and verdict["required_kbps"] == 4500.0


def test_stream_quality_probe_errors():
    from gatekeeper import CommandResult

    def failing(args, timeout):
        return CommandResult(1, "", "error: Unable to open URL")

    probe = StreamQualityProbe(GatekeeperConfig(), runner=failing)
    with pytest.raises(StreamQualityError) as excinfo:
        probe.list_qualities("https://www.twitch.tv/novastriker")
    assert "Streamlink could not read the stream qualities" in str(excinfo.value)
    with pytest.raises(StreamQualityError):
        probe.resolve_hls_url("https://www.twitch.tv/novastriker", "720p60")
    with pytest.raises(StreamQualityError):
        probe.sample("https://video-weaver.example/hls/720p60.m3u8")

    def no_json(args, timeout):
        return CommandResult(0, '{"error": "The channel is offline"}', "")

    with pytest.raises(StreamQualityError) as excinfo:
        StreamQualityProbe(GatekeeperConfig(), runner=no_json).list_qualities("https://www.twitch.tv/novastriker")
    assert "no playable streams" in str(excinfo.value)


# ---------------------------------------------------------------------------
# VOD enabled check
# ---------------------------------------------------------------------------
def test_vod_check_disabled_when_no_archive():
    verdict = evaluate_vod(None, STARTED_AT)
    assert verdict["passed"] is False and verdict["code"] == "vod_disabled"
    assert "Store past broadcasts" in verdict["message"]
    assert "Settings" in verdict["message"]


def test_vod_check_within_two_minutes():
    vod = {"id": "vod-1", "created_at": "2026-12-25T01:00:00Z", "url": "https://www.twitch.tv/videos/vod-1"}
    exact = evaluate_vod(vod, STARTED_AT)
    assert exact["passed"] is True and exact["code"] == "ok"
    assert exact["data"]["delta_seconds"] == 0.0
    plus_120 = evaluate_vod({**vod, "created_at": "2026-12-25T01:02:00Z"}, STARTED_AT)
    assert plus_120["passed"] is True and plus_120["data"]["delta_seconds"] == 120.0
    minus_120 = evaluate_vod({**vod, "created_at": "2026-12-25T00:58:00Z"}, STARTED_AT)
    assert minus_120["passed"] is True and minus_120["data"]["delta_seconds"] == -120.0


def test_vod_check_rejects_archive_outside_two_minutes():
    vod = {"id": "vod-1", "created_at": "2026-12-25T01:02:01Z"}
    late = evaluate_vod(vod, STARTED_AT)
    assert late["passed"] is False and late["code"] == "vod_mismatch"
    assert late["data"]["delta_seconds"] == 121.0
    early = evaluate_vod({**vod, "created_at": "2026-12-25T00:57:59Z"}, STARTED_AT)
    assert early["passed"] is False and early["code"] == "vod_mismatch"
    assert early["data"]["delta_seconds"] == -121.0
    unreadable = evaluate_vod({**vod, "created_at": None}, STARTED_AT)
    assert unreadable["passed"] is False and unreadable["code"] == "vod_timestamp_unreadable"
    no_start = evaluate_vod(vod, None)
    assert no_start["passed"] is False and no_start["code"] == "vod_timestamp_unreadable"


# ---------------------------------------------------------------------------
# HUD gamertag check
# ---------------------------------------------------------------------------
def test_hud_texts_pass_when_gamertag_visible():
    result = evaluate_hud_texts("NovaStriker#1234", ["NovaStriker#1234", "Kills 3"])
    assert result["passed"] is True and result["code"] == "ok"
    assert result["similarity"] == 1.0
    assert result["observed"] == "NovaStriker#1234"
    assert gamertag_similarity("NovaStriker#1234", "NovaStriker#1234") == 1.0


def test_hud_texts_fail_when_gamertag_missing_mentions_webcam_and_streamer_mode():
    result = evaluate_hud_texts("NovaStriker#1234", ["Score 12", "WebcamOverlay"])
    assert result["passed"] is False and result["code"] == "gamertag_not_visible"
    assert "webcam" in result["message"].lower()
    assert "Streamer/Anonymous Mode" in result["message"]
    assert result["similarity"] < result["threshold"]


def test_hud_texts_detect_streamer_or_anonymous_mode():
    streamer = evaluate_hud_texts("NovaStriker#1234", ["Streamer Mode", "Score 12"])
    assert streamer["passed"] is False and streamer["code"] == "streamer_mode"
    assert "Streamer/Anonymous Mode" in streamer["message"]
    anonymous = evaluate_hud_texts("NovaStriker#1234", ["Anonymous Mode enabled"])
    assert anonymous["passed"] is False and anonymous["code"] == "streamer_mode"


def test_hud_texts_require_expected_gamertag():
    result = evaluate_hud_texts("   ", ["NovaStriker#1234"])
    assert result["passed"] is False and result["code"] == "gamertag_required"


def test_hud_checker_reads_frames_and_reports_reads(monkeypatch):
    hud = make_hud(["NovaStriker#1234"])
    result = hud.check("https://video-weaver.example/hls/720p60.m3u8", "NovaStriker#1234")
    assert result["passed"] is True
    assert result["frames_checked"] == 2
    assert result["texts_read"] == 2
    missing = make_hud(["Score 12", "Kills 4"]).check("https://video-weaver.example/hls/720p60.m3u8", "NovaStriker#1234")
    assert missing["passed"] is False and missing["code"] == "gamertag_not_visible"
    empty = make_hud([]).check("https://video-weaver.example/hls/720p60.m3u8", "NovaStriker#1234")
    assert empty["passed"] is False and empty["texts_read"] == 0


def test_hud_ocr_engine_uses_settings_language_list(monkeypatch):
    """Regression: OCR_LANGUAGES must reach the engine as a list, not the raw string "en"."""
    import types

    captured: dict[str, object] = {}
    fake_engine = object()

    def fake_create_ocr_engine(settings):
        captured["settings"] = settings
        return fake_engine

    fake_ocr = types.ModuleType("ocr_readers")
    fake_ocr.create_ocr_engine = fake_create_ocr_engine  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ocr_readers", fake_ocr)
    monkeypatch.setenv("OCR_LANGUAGES", "en, fr")
    monkeypatch.setenv("OCR_CONFIDENCE_GATE", "0.87")
    hud = HudChecker(GatekeeperConfig())
    engine = hud._ocr_engine()
    assert engine is fake_engine
    settings = captured["settings"]
    assert isinstance(settings.languages, list)
    assert settings.languages == ["en", "fr"]
    assert hud._confidence_gate == 0.87


def test_hud_region_path_engine_failure_is_not_reported_as_wrong_gamertag(monkeypatch):
    from gatekeeper import HudCheckUnavailable

    hud = HudChecker(GatekeeperConfig(hud_frames=1), frame_reader=lambda url, count: ["frame-1"])

    def failing_engine():
        raise HudCheckUnavailable("EasyOCR is not installed")

    monkeypatch.setattr(hud, "_ocr_engine", failing_engine)
    result = hud.check(
        "https://video-weaver.example/hls/720p60.m3u8",
        "NovaStriker#1234",
        regions=[{"x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06}],
    )
    assert result["passed"] is False
    assert result["code"] == "hud_check_unavailable"
    assert "EasyOCR is not installed" in result["message"]
    assert "gamertag_not_visible" != result["code"]


def test_hud_region_ocr_path_and_pattern_filter(monkeypatch):
    import types

    class FakeToken:
        def __init__(self, text: str) -> None:
            self.text = text

    class BoomEngine:
        pass

    def fake_run_ocr(engine, image):
        if isinstance(engine, BoomEngine):
            raise RuntimeError("model exploded")
        return [FakeToken(f"{image} NovaStriker#1234")]

    fake_ocr = types.ModuleType("ocr_readers")
    fake_ocr.ROI = type("ROI", (), {"from_dict": classmethod(lambda cls, data: dict(data))})  # type: ignore[attr-defined]
    fake_ocr.crop_and_preprocess = lambda frame, roi, pre: f"crop[{roi['x']}]{frame}"  # type: ignore[attr-defined]
    fake_ocr.merge_preprocess = lambda *overrides: dict(overrides[-1] or {})  # type: ignore[attr-defined]
    fake_ocr.filter_tokens = lambda tokens, gate: list(tokens)  # type: ignore[attr-defined]
    fake_ocr.run_ocr = fake_run_ocr  # type: ignore[attr-defined]
    fake_ocr.to_bgr_for_ocr = lambda image: image  # type: ignore[attr-defined]
    fake_ocr.tokens_text = lambda tokens: " ".join(token.text for token in tokens)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ocr_readers", fake_ocr)

    hud = HudChecker(GatekeeperConfig(), frame_reader=lambda url, count: ["frame-1"])
    hud._engine = object()
    hud._confidence_gate = 0.9
    region = {"roi": {"x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06}}
    assert hud._read_region("frame-1", region) == "crop[0.02]frame-1 NovaStriker#1234"
    with_pattern = {**region, "pattern": r"^NovaStriker#\d{4}$"}
    assert hud._read_region("frame-1", with_pattern) is None
    with pytest.raises(HudCheckUnavailable):
        hud._read_region("frame-1", region, BoomEngine())

    result = hud.check("https://video-weaver.example/hls/720p60.m3u8", "NovaStriker#1234", regions=[region])
    assert result["passed"] is True and result["observed"].endswith("NovaStriker#1234")


def test_hud_checker_unavailable_ocr_fails_with_clear_message():
    from gatekeeper import HudCheckUnavailable

    hud = make_hud(error=HudCheckUnavailable("OpenCV (cv2) is not available"))
    result = hud.check("https://video-weaver.example/hls/720p60.m3u8", "NovaStriker#1234")
    assert result["passed"] is False
    assert result["code"] == "hud_check_unavailable"
    assert "could not be verified" in result["message"]
    assert "NovaStriker#1234" in result["message"]


def test_hud_regions_normalization():
    from gatekeeper import hud_regions_from_template

    regions = hud_regions_from_template(
        [
            {"id": "gamertag", "x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06, "pattern": "^[A-Za-z0-9_#]+$"},
            {"name": "nested", "roi": {"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.1}, "preprocess": {"scale": 2}},
            {"x": 0.9, "y": 0.9, "w": 0.5, "h": 0.5},  # outside the frame -> dropped
            {"x": "bad", "y": 0, "w": 0.1, "h": 0.1},  # non-numeric -> dropped
        ]
    )
    assert len(regions) == 2
    assert regions[0]["roi"] == {"x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06}
    assert regions[0]["pattern"] == "^[A-Za-z0-9_#]+$"
    assert regions[1]["roi"] == {"x": 0.1, "y": 0.1, "w": 0.2, "h": 0.1}
    assert regions[1]["preprocess"] == {"scale": 2}
    assert hud_regions_from_template(None) == []


# ---------------------------------------------------------------------------
# GatekeeperService preflight
# ---------------------------------------------------------------------------
def test_preflight_passes_all_five_checks():
    helix = FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT)
    probe = FakeProbe()  # picks 1080p60 but sample below is 720p60 5000 kbps
    service = make_service(helix=helix, probe=probe)
    result = service.preflight(
        PreflightRequest(
            channel="https://www.twitch.tv/novaStriker",
            in_game_gamertag="NovaStriker#1234",
            h2h_match_id="11111111-1111-4111-8111-111111111111",
            player_slot="player1",
        )
    )
    assert result["event"] == "gatekeeper.preflight"
    assert result["passed"] is True
    assert result["channel"] == "novaStriker" or result["channel"] == "novastriker"
    assert [check["id"] for check in result["checks"]] == ["live", "vod", "clips", "quality", "hud"]
    assert all(check["status"] == "pass" for check in result["checks"])
    assert result["failed_checks"] == [] and result["skipped_checks"] == []
    by_id = {check["id"]: check for check in result["checks"]}
    assert by_id["live"]["data"]["started_at"] == STARTED_AT
    assert by_id["live"]["data"]["type"] == "live"
    assert by_id["vod"]["data"]["vod_id"] == "vod-1"
    assert by_id["vod"]["data"]["delta_seconds"] == 30.0
    assert by_id["clips"]["data"]["clip_url"] == "https://clips.twitch.tv/ClipABC"
    assert by_id["clips"]["data"]["status_code"] == 202
    assert by_id["quality"]["data"]["expected_tier"] == "1080p60"  # Streamlink offered/tested 1080p60
    assert by_id["quality"]["data"]["tier"] == "720p60"  # FFprobe measured 720p60
    assert by_id["quality"]["data"]["required_kbps"] == 4500.0
    assert by_id["quality"]["data"]["measured_kbps"] == 5000.0
    assert by_id["hud"]["data"]["observed"] == "NovaStriker#1234"
    assert by_id["hud"]["data"]["similarity"] == 1.0
    assert result["user"]["user_id"] == "42"
    assert result["stream"]["started_at"] == STARTED_AT
    assert result["match"]["h2h_match_id"] == "11111111-1111-4111-8111-111111111111"
    assert result["match"]["player_slot"] == "player1"
    assert result["requirements"]["allowed_qualities"] == ["1080p60", "720p60", "720p30"]
    assert result["requirements"]["min_bitrate_kbps"] == {"720p30": 2500.0, "720p60": 4500.0, "1080p60": 6000.0}
    assert ("get_latest_archive_vod", "42") in helix.calls
    assert ("create_clip", "42") in helix.calls


def test_preflight_carries_tournament_match_scope():
    service = make_service()
    result = service.preflight(
        PreflightRequest(
            channel="novastriker",
            in_game_gamertag="NovaStriker#1234",
            tournament_id="t_firestorm",
            tournament_match_id="r1-m2",
            game_id="bo7",
        )
    )
    assert result["passed"] is True
    assert result["match"]["tournament_id"] == "t_firestorm"
    assert result["match"]["tournament_match_id"] == "r1-m2"
    assert result["match"]["game_id"] == "bo7"


def test_preflight_offline_stream_rejects_and_skips_remaining_checks():
    helix = FakeHelix(stream=None, vod=_DEFAULT, clip=_DEFAULT)
    service = make_service(helix=helix)
    result = service.preflight(PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234"))
    assert result["passed"] is False
    assert result["failed_checks"] == ["live"]
    assert result["skipped_checks"] == ["vod", "clips", "quality", "hud"]
    live = result["checks"][0]
    assert live["status"] == "fail" and live["code"] == "stream_offline"
    assert len(result["checks"]) == 5
    assert result["stream"] is None
    called = {call[0] for call in helix.calls}
    assert "create_clip" not in called and "get_latest_archive_vod" not in called


def test_preflight_non_live_type_rejected():
    helix = FakeHelix(stream={"type": "vod", "id": "x"}, vod=_DEFAULT, clip=_DEFAULT)
    result = make_service(helix=helix).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["checks"][0]["code"] == "stream_offline"


def test_preflight_user_not_found():
    helix = FakeHelix(user=None, stream=None, vod=_DEFAULT, clip=_DEFAULT)
    result = make_service(helix=helix).preflight(
        PreflightRequest(channel="ghostchannel", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["checks"][0]["code"] == "user_not_found"
    assert result["skipped_checks"] == ["vod", "clips", "quality", "hud"]


def test_preflight_invalid_channel_and_invalid_input():
    service = make_service()
    bad = service.preflight(PreflightRequest(channel="https://youtube.com/@someone", in_game_gamertag="NovaStriker#1234"))
    assert bad["passed"] is False
    assert bad["channel"] is None
    assert bad["checks"][0]["code"] == "invalid_channel"
    with pytest.raises(ValidationError):
        PreflightRequest(channel="   ", in_game_gamertag="NovaStriker#1234")
    with pytest.raises(ValidationError):
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234", tournament_match_id="r1-m1")
    with pytest.raises(ValidationError):
        PreflightRequest(
            channel="novastriker",
            in_game_gamertag="NovaStriker#1234",
            tournament_id="t_x",
            tournament_match_id="r1-m1",
            h2h_match_id="11111111-1111-4111-8111-111111111111",
        )


def test_preflight_without_helix_credentials_fails_clearly():
    class UnconfiguredHelix(FakeHelix):
        def get_user(self, login: str):
            raise HelixError("Twitch Helix credentials are not configured.", code="helix_not_configured")

    result = make_service(helix=UnconfiguredHelix()).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["checks"][0]["code"] == "helix_not_configured"
    assert "not configured" in result["checks"][0]["message"]


def test_preflight_vod_disabled_rejects():
    helix = FakeHelix(stream=_DEFAULT, vod=None, clip=_DEFAULT)
    result = make_service(helix=helix).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["failed_checks"] == ["vod"]
    vod = next(check for check in result["checks"] if check["id"] == "vod")
    assert vod["code"] == "vod_disabled"
    assert "Store past broadcasts" in vod["message"]
    # The other independent checks still ran.
    assert {check["status"] for check in result["checks"] if check["id"] != "vod"} == {"pass"}


def test_preflight_vod_mismatch_rejects():
    helix = FakeHelix(stream=_DEFAULT, vod={"id": "old-vod", "created_at": "2026-12-24T20:00:00Z"}, clip=_DEFAULT)
    result = make_service(helix=helix).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    vod = next(check for check in result["checks"] if check["id"] == "vod")
    assert vod["code"] == "vod_mismatch"


def test_preflight_clips_disabled_rejects_and_prompts_player():
    helix = FakeHelix(
        stream=_DEFAULT,
        vod=_DEFAULT,
        clip=HelixError(
            "Twitch refused to create the verification clip (HTTP 403): clips disabled. Ask the player to enable Clips.",
            status_code=403,
            code="clips_disabled",
        ),
    )
    result = make_service(helix=helix).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["failed_checks"] == ["clips"]
    clips = next(check for check in result["checks"] if check["id"] == "clips")
    assert clips["code"] == "clips_disabled"
    assert "enable Clips" in clips["message"]


def test_preflight_low_bitrate_rejects_but_hud_still_runs():
    probe = FakeProbe(sample=make_sample(width=1280, height=720, fps=60.0, kbps=4400.0))
    result = make_service(probe=probe).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    assert result["failed_checks"] == ["quality"]
    quality = next(check for check in result["checks"] if check["id"] == "quality")
    assert quality["code"] == "bitrate_too_low"
    assert quality["data"]["required_kbps"] == 4500.0
    assert quality["data"]["measured_kbps"] == 4400.0
    hud = next(check for check in result["checks"] if check["id"] == "hud")
    assert hud["status"] == "pass"


def test_preflight_only_480p_offered_never_falls_back():
    probe = FakeProbe(qualities=("audio_only", "480p", "360p"))
    result = make_service(probe=probe).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    quality = next(check for check in result["checks"] if check["id"] == "quality")
    assert quality["status"] == "fail" and quality["code"] == "quality_probe_failed"
    assert "never falls back to 480p" in quality["message"]
    assert "offered" not in quality["data"]
    hud = next(check for check in result["checks"] if check["id"] == "hud")
    assert hud["status"] == "skipped" and hud["code"] == "no_hls_url"
    assert result["failed_checks"] == ["quality"]
    assert result["skipped_checks"] == ["hud"]
    assert not any(call[0] == "sample" for call in probe.calls)


def test_preflight_ffprobe_failure_is_reported():
    probe = FakeProbe(sample_error=StreamQualityError("FFprobe could not sample the HLS stream: timeout"))
    result = make_service(probe=probe).preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234")
    )
    assert result["passed"] is False
    quality = next(check for check in result["checks"] if check["id"] == "quality")
    assert quality["code"] == "quality_probe_failed"
    assert "FFprobe could not sample" in quality["message"]
    hud = next(check for check in result["checks"] if check["id"] == "hud")
    assert hud["status"] == "pass"  # HLS URL resolved before FFprobe failed


def test_preflight_hud_blocked_or_wrong_gamertag_rejects():
    service = make_service(hud=make_hud(["Score 12", "WebcamOverlay"]))
    result = service.preflight(PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234"))
    assert result["passed"] is False
    assert result["failed_checks"] == ["hud"]
    hud = next(check for check in result["checks"] if check["id"] == "hud")
    assert hud["code"] == "gamertag_not_visible"
    assert "webcam" in hud["message"].lower()
    assert "Streamer/Anonymous Mode" in hud["message"]


def test_preflight_streamer_mode_rejects():
    service = make_service(hud=make_hud(["Streamer Mode", "Score 12"]))
    result = service.preflight(PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234"))
    hud = next(check for check in result["checks"] if check["id"] == "hud")
    assert result["passed"] is False and hud["code"] == "streamer_mode"


def test_preflight_passes_hud_regions_to_checker():
    seen: list[object] = []

    class RecordingHud:
        def check(self, hls_url, expected, regions=None):
            seen.append((hls_url, expected, regions))
            return {"passed": True, "code": "ok", "message": "ok", "expected": expected, "observed": expected, "similarity": 1.0, "threshold": 0.82}

    config = GatekeeperConfig(twitch_client_id="id", twitch_client_secret="secret")
    service = GatekeeperService(
        config,
        helix=FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT),
        quality_probe=FakeProbe(qualities=("720p60", "720p"), sample=make_sample(kbps=4600.0)),
        hud_checker=RecordingHud(),  # type: ignore[arg-type]
    )
    regions = [{"x": 0.02, "y": 0.78, "w": 0.3, "h": 0.06}]
    result = service.preflight(
        PreflightRequest(channel="novastriker", in_game_gamertag="NovaStriker#1234", hud_regions=regions)
    )
    assert result["passed"] is True
    assert seen[0][0] == "https://video-weaver.example/hls/720p60.m3u8"
    assert seen[0][1] == "NovaStriker#1234"
    assert seen[0][2] == regions
    quality = next(check for check in result["checks"] if check["id"] == "quality")
    assert quality["data"]["streamlink_quality"] == "720p60"
    assert quality["data"]["required_kbps"] == 4500.0


# ---------------------------------------------------------------------------
# Stream markers
# ---------------------------------------------------------------------------
def test_markers_start_uses_env_user_token():
    helix = FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT, user_access_token="env-user-token")
    service = make_service(helix=helix)
    result = service.markers(MarkerRequest(channel="https://www.twitch.tv/novastriker", stage="start"))
    assert result["event"] == "gatekeeper.markers"
    assert result["passed"] is True and result["code"] == "ok"
    assert result["stage"] == "start"
    assert result["marker"]["marker_id"] == "marker-1"
    assert result["marker"]["description"] == "VANTA match start marker"
    marker_calls = [call for call in helix.calls if call[0] == "create_stream_marker"]
    assert marker_calls == [("create_stream_marker", "42", "VANTA match start marker", None, "env-user-token")]


def test_markers_use_per_channel_tokens_for_both_players():
    helix = FakeHelix(
        stream=_DEFAULT,
        vod=_DEFAULT,
        clip=_DEFAULT,
        user_access_token="env-user-token",
        user_access_tokens={"rival": "rival-token"},
    )
    service = make_service(helix=helix)

    rival = service.markers(MarkerRequest(channel="https://www.twitch.tv/Rival", stage="start"))
    assert rival["passed"] is True
    assert [c for c in helix.calls if c[0] == "create_stream_marker"][-1][4] == "rival-token"

    home = service.markers(MarkerRequest(channel="novastriker", stage="end"))
    assert home["passed"] is True
    assert [c for c in helix.calls if c[0] == "create_stream_marker"][-1][4] == "env-user-token"
    assert service.health()["marker_token_channels"] == ["rival"]
    assert "rival-token" not in str(service.health())


def test_markers_fail_when_channel_has_no_token_and_no_default():
    helix = FakeHelix(
        stream=_DEFAULT,
        vod=_DEFAULT,
        clip=_DEFAULT,
        user_access_token=None,
        user_access_tokens={"rival": "rival-token"},
    )
    service = make_service(helix=helix)
    other = service.markers(MarkerRequest(channel="novastriker", stage="start"))
    assert other["passed"] is False and other["code"] == "user_token_missing"
    other_with_override = service.markers(
        MarkerRequest(channel="novastriker", stage="start", user_access_token="request-token")
    )
    assert other_with_override["passed"] is True
    assert [c for c in helix.calls if c[0] == "create_stream_marker"][-1][4] == "request-token"


def test_markers_end_with_description_duration_and_override_token():
    helix = FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT, user_access_token="env-user-token")
    service = make_service(helix=helix)
    result = service.markers(
        MarkerRequest(
            channel="novastriker",
            stage="end",
            description="VANTA H2H match end",
            duration_seconds=1520,
            user_access_token="override-token",
        )
    )
    assert result["passed"] is True
    assert result["marker"]["description"] == "VANTA H2H match end"
    marker_calls = [call for call in helix.calls if call[0] == "create_stream_marker"]
    assert marker_calls == [("create_stream_marker", "42", "VANTA H2H match end", 1520, "override-token")]
    assert "user_access_token" not in result and "override-token" not in str(result)


def test_markers_without_user_token_fail_clearly():
    helix = FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT, user_access_token=None)
    result = make_service(helix=helix).markers(MarkerRequest(channel="novastriker", stage="start"))
    assert result["passed"] is False
    assert result["code"] == "user_token_missing"
    assert "user access token" in result["message"]
    assert result["marker"] is None


def test_markers_invalid_channel_and_unknown_user():
    service = make_service()
    bad = service.markers(MarkerRequest(channel="https://example.com/nope", stage="start"))
    assert bad["passed"] is False and bad["code"] == "invalid_channel"
    helix = FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT, user=None)
    unknown = make_service(helix=helix).markers(MarkerRequest(channel="ghostchannel", stage="start"))
    assert unknown["passed"] is False and unknown["code"] == "user_not_found"


def test_markers_twitch_error_is_reported():
    helix = FakeHelix(
        stream=_DEFAULT,
        vod=_DEFAULT,
        clip=_DEFAULT,
        marker_error=HelixError(
            "Twitch Helix POST /streams/markers failed with HTTP 400: stream is offline",
            status_code=400,
            code="marker_failed",
            detail="stream is offline",
        ),
    )
    result = make_service(helix=helix).markers(MarkerRequest(channel="novastriker", stage="end"))
    assert result["passed"] is False and result["code"] == "marker_failed"
    assert "channel:manage:broadcast" in result["message"]
    assert "end" in result["message"]


# ---------------------------------------------------------------------------
# FastAPI router endpoints
# ---------------------------------------------------------------------------
def build_client(service) -> TestClient:
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_gatekeeper_service] = lambda: service
    return TestClient(app)


def test_router_health_endpoint():
    client = build_client(make_service())
    response = client.get("/gatekeeper/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok" and body["service"] == "gatekeeper"
    assert body["allowed_qualities"] == ["1080p60", "720p60", "720p30"]
    assert body["min_bitrate_kbps"]["1080p60"] == 6000.0


def test_router_preflight_endpoint_pass_and_fail():
    client = build_client(make_service())
    response = client.post(
        "/gatekeeper/preflight",
        json={"channel": "novastriker", "in_game_gamertag": "NovaStriker#1234", "player_slot": "player2"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["passed"] is True
    assert [check["id"] for check in body["checks"]] == ["live", "vod", "clips", "quality", "hud"]
    assert body["match"]["player_slot"] == "player2"
    assert body["checks"][0]["data"]["started_at"] == STARTED_AT

    offline_client = build_client(make_service(helix=FakeHelix(stream=None, vod=_DEFAULT, clip=_DEFAULT)))
    offline = offline_client.post(
        "/gatekeeper/preflight", json={"channel": "novastriker", "in_game_gamertag": "NovaStriker#1234"}
    )
    assert offline.status_code == 200
    offline_body = offline.json()
    assert offline_body["passed"] is False
    assert offline_body["failed_checks"] == ["live"]


def test_router_preflight_validation_errors():
    client = build_client(make_service())
    missing_tag = client.post("/gatekeeper/preflight", json={"channel": "novastriker"})
    assert missing_tag.status_code == 422
    empty_channel = client.post("/gatekeeper/preflight", json={"channel": "  ", "in_game_gamertag": "NovaStriker#1234"})
    assert empty_channel.status_code == 422
    bad_tournament = client.post(
        "/gatekeeper/preflight",
        json={"channel": "novastriker", "in_game_gamertag": "NovaStriker#1234", "tournament_match_id": "r1-m1"},
    )
    assert bad_tournament.status_code == 422


def test_router_markers_endpoint():
    client = build_client(make_service())
    response = client.post(
        "/gatekeeper/markers",
        json={"channel": "novastriker", "stage": "start", "description": "VANTA H2H start", "duration_seconds": 0},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["passed"] is True and body["stage"] == "start"
    assert body["marker"]["marker_id"] == "marker-1"
    assert body["marker"]["description"] == "VANTA H2H start"

    invalid_stage = client.post("/gatekeeper/markers", json={"channel": "novastriker", "stage": "middle"})
    assert invalid_stage.status_code == 422

    no_token_client = build_client(make_service(helix=FakeHelix(stream=_DEFAULT, vod=_DEFAULT, clip=_DEFAULT, user_access_token=None)))
    denied = no_token_client.post("/gatekeeper/markers", json={"channel": "novastriker", "stage": "end"})
    assert denied.status_code == 200
    assert denied.json()["passed"] is False and denied.json()["code"] == "user_token_missing"


def test_router_uses_dependency_override_and_real_service():
    # Same service object the app would build from env, using injected fakes for I/O.
    service = make_service()
    client = build_client(service)
    assert client.get("/gatekeeper/health").json()["helix_configured"] is True
