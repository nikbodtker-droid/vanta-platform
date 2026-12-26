"""Tests for Twitch auth mocks, env settings, and real FFmpeg audio probing."""

from __future__ import annotations

import math
import shutil
import struct
import wave

import pytest

from config import Settings, load_dotenv
from stream_worker import FFmpegAudioProbe
from twitch_auth import (
    TwitchAuthError,
    check_vod_enabled,
    credentials_configured,
    extract_channel,
    get_twitch_user,
    normalize_twitch_url,
    verify_streamer_live,
)


def _clear_twitch_env(monkeypatch):
    monkeypatch.delenv("TWITCH_CLIENT_ID", raising=False)
    monkeypatch.delenv("TWITCH_CLIENT_SECRET", raising=False)


def test_extract_channel_and_normalize_url():
    assert extract_channel("https://www.twitch.tv/NeonPhantom") == "NeonPhantom"
    assert extract_channel("twitch.tv/neon_123") == "neon_123"
    assert extract_channel("m.twitch.tv/alpha") == "alpha"
    assert extract_channel("neon_123") == "neon_123"
    assert extract_channel("https://youtube.com/watch?v=abc") is None
    assert extract_channel("https://www.twitch.tv/videos/123") is None
    assert extract_channel("https://www.twitch.tv/") is None
    assert extract_channel("bad channel!") is None
    assert normalize_twitch_url("twitch.tv/Alpha_Channel") == "https://www.twitch.tv/Alpha_Channel"
    assert normalize_twitch_url("https://youtube.com/watch?v=abc") is None


def test_twitch_placeholder_mocks_without_credentials(monkeypatch):
    _clear_twitch_env(monkeypatch)
    assert credentials_configured() is False
    user = get_twitch_user("https://www.twitch.tv/NeonPhantom")
    assert user["mock"] is True and user["login"] == "neonphantom" and user["id"].startswith("mock-")
    live = verify_streamer_live("NeonPhantom")
    assert live["is_live"] is True and live["mock"] is True and live["channel"] == "NeonPhantom"
    vod = check_vod_enabled("NeonPhantom")
    assert vod["vod_enabled"] is True and vod["mock"] is True
    assert get_twitch_user("not valid!")["error"] == "INVALID_CHANNEL"
    assert verify_streamer_live("https://www.twitch.tv/videos/1")["is_live"] is False
    assert check_vod_enabled("https://www.twitch.tv/videos/1")["vod_enabled"] is False


def test_twitch_placeholder_switches_to_helix_when_credentials_set(monkeypatch):
    _clear_twitch_env(monkeypatch)
    monkeypatch.setenv("TWITCH_CLIENT_ID", "cid")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "secret")
    assert credentials_configured() is True

    calls = []

    def fake_helix_get(path, params, client_id, client_secret):
        calls.append((path, params, client_id, client_secret))
        if path == "/users":
            return {"data": [{"id": "42", "login": "alpha", "display_name": "Alpha", "profile_image_url": "x"}]}
        if path == "/streams":
            return {"data": [{"title": "Ranked", "viewer_count": 99, "started_at": "2026-01-01T00:00:00Z"}]}
        if path == "/videos":
            return {"data": [{"id": "vid1"}]}
        return {"data": []}

    monkeypatch.setattr("twitch_auth._helix_get", fake_helix_get)
    user = get_twitch_user("alpha")
    assert user["id"] == "42" and user["mock"] is False and user["source"] == "twitch_helix"
    live = verify_streamer_live("alpha")
    assert live["is_live"] is True and live["title"] == "Ranked" and live["viewer_count"] == 99
    vod = check_vod_enabled("alpha")
    assert vod["vod_enabled"] is True and vod["latest_video_id"] == "vid1"
    assert [call[0] for call in calls] == ["/users", "/streams", "/users", "/videos"]


def test_twitch_real_mode_propagates_errors(monkeypatch):
    _clear_twitch_env(monkeypatch)
    monkeypatch.setenv("TWITCH_CLIENT_ID", "cid")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "secret")

    def failing(*args, **kwargs):
        raise TwitchAuthError("network down")

    monkeypatch.setattr("twitch_auth._helix_get", failing)
    with pytest.raises(TwitchAuthError):
        get_twitch_user("alpha")


# ---------------------------------------------------------------------------
# Settings / env
# ---------------------------------------------------------------------------
def test_settings_defaults_match_requirements(monkeypatch):
    for key in [
        "MAX_CONCURRENT_MATCHES",
        "RETENTION_DAYS",
        "CLEANUP_INTERVAL_HOURS",
        "OCR_BACKEND",
        "OCR_CONFIDENCE_GATE",
        "OCR_STABLE_FRAMES",
        "SAMPLE_INTERVAL_SECONDS",
        "FAST_SAMPLE_INTERVAL_SECONDS",
        "FAST_PROGRESS_THRESHOLD",
        "PRE_MATCH_WINDOW_SECONDS",
        "FROZEN_FRAME_SECONDS",
        "WEBHOOK_URL",
        "WEBHOOK_SECRET",
        "GAMES_CONFIG_PATH",
        "PROOFS_DIR",
    ]:
        monkeypatch.delenv(key, raising=False)
    settings = Settings.from_env(load_env_file=False)
    assert settings.max_concurrent_matches == 10
    assert settings.retention_days == 7
    assert settings.cleanup_interval_hours == 6
    assert settings.ocr_confidence_gate == 0.90
    assert settings.ocr_stable_frames == 3
    assert settings.sample_interval_seconds == 3.0
    assert settings.fast_sample_interval_seconds == 1.0
    assert settings.fast_progress_threshold == 0.80
    assert settings.pre_match_window_seconds == 30.0
    assert settings.frozen_frame_seconds == 30.0
    assert settings.ocr_backend == "easyocr"
    settings.validate()


def test_settings_env_overrides_and_validation(monkeypatch):
    monkeypatch.setenv("MAX_CONCURRENT_MATCHES", "3")
    monkeypatch.setenv("RETENTION_DAYS", "10")
    monkeypatch.setenv("OCR_BACKEND", "paddleocr")
    monkeypatch.setenv("OCR_GPU", "true")
    monkeypatch.setenv("WEBHOOK_URL", "https://example.com/hook")
    settings = Settings.from_env(load_env_file=False)
    assert settings.max_concurrent_matches == 3 and settings.retention_days == 10
    assert settings.ocr_backend == "paddleocr" and settings.ocr_gpu is True
    assert settings.webhook_url == "https://example.com/hook"
    with pytest.raises(ValueError):
        Settings(max_concurrent_matches=0).validate()
    with pytest.raises(ValueError):
        Settings(ocr_confidence_gate=1.2).validate()
    with pytest.raises(ValueError):
        Settings(fast_sample_interval_seconds=4.0, sample_interval_seconds=3.0).validate()
    with pytest.raises(ValueError):
        Settings(ocr_backend="cloud_vision").validate()


def test_load_dotenv_does_not_override_existing_env(tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    env_file.write_text('TEST_REFEREE_A=from_file\nTEST_REFEREE_B="quoted value"\n# comment\n', encoding="utf-8")
    monkeypatch.delenv("TEST_REFEREE_A", raising=False)
    monkeypatch.delenv("TEST_REFEREE_B", raising=False)
    monkeypatch.setenv("TEST_REFEREE_B", "already_set")
    load_dotenv(env_file)
    import os

    assert os.environ["TEST_REFEREE_A"] == "from_file"
    assert os.environ["TEST_REFEREE_B"] == "already_set"


# ---------------------------------------------------------------------------
# Real FFmpeg audio probe (uses system ffmpeg or imageio-ffmpeg static binary)
# ---------------------------------------------------------------------------
def _write_wav(path, *, seconds: float = 2.0, amplitude: int = 0, frequency: float = 440.0) -> None:
    rate = 44100
    frames = int(rate * seconds)
    samples = []
    for i in range(frames):
        value = int(amplitude * math.sin(2 * math.pi * frequency * i / rate)) if amplitude else 0
        samples.append(struct.pack("<h", max(-32768, min(32767, value))))
    with wave.open(str(path), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"".join(samples))


def test_real_ffmpeg_audio_probe_detects_tone_and_silence(tmp_path):
    probe = FFmpegAudioProbe(silence_db=-60.0)
    if probe.find_binary() is None:
        pytest.skip("No ffmpeg binary available on this machine")
    tone = tmp_path / "tone.wav"
    silence = tmp_path / "silence.wav"
    _write_wav(tone, amplitude=14000)
    _write_wav(silence, amplitude=0)

    active = probe.probe_sync(str(tone), duration=1.0, timeout=15.0)
    assert active.available is True, active.error
    assert active.silent is False
    assert active.mean_db is not None and active.mean_db > -60

    quiet = probe.probe_sync(str(silence), duration=1.0, timeout=15.0)
    assert quiet.available is True, quiet.error
    assert quiet.silent is True
    assert quiet.max_db is not None and quiet.max_db <= -60


def test_real_ffmpeg_audio_probe_handles_bad_input(tmp_path):
    probe = FFmpegAudioProbe()
    if probe.find_binary() is None:
        pytest.skip("No ffmpeg binary available on this machine")
    result = probe.probe_sync(str(tmp_path / "missing.m3u8"), duration=1.0, timeout=5.0)
    assert result.available is False and result.error
