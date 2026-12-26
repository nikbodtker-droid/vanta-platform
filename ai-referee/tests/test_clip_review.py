"""Tests for the AI Clip Review module (one clip -> Gemini -> normalized stats).

Runs without the heavy OCR/OpenCV stack:

    cd ai-referee && pytest --noconftest tests/test_clip_review.py -q
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import clip_review as cr  # noqa: E402


# ---------------------------------------------------------------------------
# Fakes
# ---------------------------------------------------------------------------
async def _no_sleep(_seconds: float) -> None:
    return None


def shooter_json(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "game": "Call of Duty: Warzone",
        "category": "shooter",
        "detail": "battle royale",
        "tracked_player": "ShadowStriker#8821",
        "answer": "You had 4 kills, 1 assist and 2 deaths in this clip.",
        "primary": {"label": "Kills", "value": "4"},
        "stats": [
            {"label": "Kills", "value": "4"},
            {"label": "Assists", "value": "1"},
            {"label": "Deaths", "value": "2"},
        ],
        "evidence": [{"time": "0:42", "note": "Kill feed shows two eliminations."}],
        "confidence": 0.86,
        "caveats": "Kills were counted from the kill feed; no final scoreboard is shown.",
    }
    payload.update(overrides)
    return payload


def baseball_json(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "game": "MLB The Show 25",
        "category": "sports",
        "detail": "baseball",
        "tracked_player": "POV player",
        "answer": "Your team scored 3 runs in this clip.",
        "primary": {"label": "Runs", "value": "3"},
        "stats": [
            {"label": "Runs", "value": "3"},
            {"label": "Hits", "value": "5"},
            {"label": "RBIs", "value": "Not shown"},
        ],
        "evidence": [{"time": "1:10", "note": "Scorebug shows away team 3."}],
        "confidence": 0.91,
        "caveats": "",
    }
    payload.update(overrides)
    return payload


class FakeGemini:
    """In-process stand-in for the Gemini REST API (Files API + generateContent)."""

    def __init__(
        self,
        review: dict[str, Any] | None = None,
        *,
        text: str | None = None,
        generate_error: tuple[int, dict[str, Any]] | None = None,
        reject_media_processing: bool = False,
        require_bare_media_part: bool = False,
        states: list[str] | None = None,
    ) -> None:
        self.review = review if review is not None else shooter_json()
        self.text = text
        self.generate_error = generate_error
        self.reject_media_processing = reject_media_processing
        self.require_bare_media_part = require_bare_media_part
        self.states = list(states or ["PROCESSING", "ACTIVE"])
        self.requests: list[dict[str, Any]] = []
        self.uploaded_bytes = b""
        self.deleted: list[str] = []
        self.generate_calls = 0

    def transport(self) -> httpx.MockTransport:
        return httpx.MockTransport(self.handle)

    def handle(self, request: httpx.Request) -> httpx.Response:
        body = request.read()
        entry: dict[str, Any] = {
            "method": request.method,
            "url": str(request.url),
            "path": request.url.path,
            "headers": {key.lower(): value for key, value in request.headers.items()},
            "body": body,
        }
        try:
            entry["json"] = json.loads(body.decode("utf-8")) if body else None
        except Exception:
            entry["json"] = None
        self.requests.append(entry)

        path = request.url.path
        if request.method == "POST" and path == "/upload/v1beta/files":
            return httpx.Response(
                200,
                headers={"x-goog-upload-url": "https://gemini.test/upload-session/abc123"},
                json={"file": {"name": "files/mock-1", "state": "PROCESSING"}},
            )
        if request.method == "POST" and path == "/upload-session/abc123":
            self.uploaded_bytes = body
            mime = request.headers.get("x-goog-upload-header-content-type") or request.headers.get("content-type") or "video/mp4"
            return httpx.Response(
                200,
                json={
                    "file": {
                        "name": "files/mock-1",
                        "uri": "https://gemini.test/v1beta/files/mock-1",
                        "mimeType": mime,
                        "state": "PROCESSING",
                    }
                },
            )
        if request.method == "GET" and path == "/v1beta/files/mock-1":
            state = self.states.pop(0) if len(self.states) > 1 else self.states[0]
            return httpx.Response(
                200,
                json={
                    "file": {
                        "name": "files/mock-1",
                        "uri": "https://gemini.test/v1beta/files/mock-1",
                        "mimeType": "video/mp4",
                        "state": state,
                    }
                },
            )
        if request.method == "DELETE" and path.startswith("/v1beta/files/"):
            self.deleted.append(path.rsplit("/", 1)[-1])
            return httpx.Response(200, json={})
        if request.method == "POST" and path.endswith(":generateContent"):
            self.generate_calls += 1
            payload = entry.get("json") or {}
            parts = ((payload.get("contents") or [{}])[0] or {}).get("parts") or []
            video_part = parts[0] if parts else {}
            if self.reject_media_processing and "mediaProcessing" in video_part:
                return httpx.Response(400, json={"error": {"code": 400, "message": "Invalid JSON payload: Unknown name mediaProcessing"}})
            if self.require_bare_media_part and "mediaProcessing" in video_part:
                return httpx.Response(400, json={"error": {"code": 400, "message": "mediaProcessing not supported for this model"}})
            if self.generate_error is not None:
                status, payload = self.generate_error
                return httpx.Response(status, json=payload)
            text = self.text if self.text is not None else json.dumps(self.review)
            return httpx.Response(
                200,
                json={
                    "candidates": [
                        {
                            "content": {"parts": [{"text": text}]},
                            "finishReason": "STOP",
                        }
                    ]
                },
            )
        return httpx.Response(404, json={"error": {"code": 404, "message": f"unhandled mock route {request.method} {path}"}})


class FakeDownloader:
    def __init__(
        self,
        *,
        filename: str = "source.mp4",
        payload: bytes = b"fake-mp4-bytes",
        title: str = "Insane Warzone clutch",
        duration: float | None = 42.0,
        video_id: str | None = None,
    ) -> None:
        self.filename = filename
        self.payload = payload
        self.title = title
        self.duration = duration
        self.video_id = video_id
        self.calls: list[dict[str, Any]] = []

    def __call__(
        self,
        url: str,
        dest_dir: str,
        *,
        max_seconds: int = 1200,
        timeout: float = 180.0,
        start_seconds: int | None = None,
        end_seconds: int | None = None,
        live_channel: bool = False,
    ) -> cr.DownloadedClip:
        self.calls.append(
            {
                "url": url,
                "dest_dir": dest_dir,
                "max_seconds": max_seconds,
                "timeout": timeout,
                "start_seconds": start_seconds,
                "end_seconds": end_seconds,
                "live_channel": live_channel,
            }
        )
        path = Path(dest_dir) / self.filename
        path.write_bytes(self.payload)
        window = None
        if start_seconds is not None or end_seconds is not None:
            try:
                window = cr.clip_ocr.plan_time_window(
                    self.duration,
                    max_seconds=max_seconds,
                    start_seconds=start_seconds,
                    end_seconds=end_seconds,
                )
            except cr.clip_ocr.OcrError as exc:
                raise cr.ClipError(exc.status_code, exc.code, exc.message) from exc
        read_start = window.read_start if window is not None else None
        read_end = window.read_end if window is not None else None
        selected_start = window.selected_start if window is not None else None
        selected_end = window.selected_end if window is not None else None
        partial = bool(window.partial_segment) if window is not None else False
        return cr.DownloadedClip(
            path=path,
            title=self.title,
            duration_seconds=self.duration,
            read_start_seconds=read_start,
            read_end_seconds=read_end,
            selected_start_seconds=selected_start,
            selected_end_seconds=selected_end,
            partial_segment=partial,
            video_id=self.video_id,
        )


def make_settings(**overrides: Any) -> cr.ClipSettings:
    values: dict[str, Any] = {
        "api_key": "test-key",
        "model": "gemini-3.8-flash",
        "api_base": "https://gemini.test",
        "upload_limit_mb": 200,
        "max_twitch_seconds": 1200,
        "timeout_seconds": 30.0,
        "download_timeout_seconds": 30.0,
        # Old tests exercise the Gemini path; OCR tests turn the local reader on explicitly.
        "ocr_enabled": False,
    }
    values.update(overrides)
    return cr.ClipSettings(**values)


def make_client(
    gemini: FakeGemini,
    *,
    downloader: FakeDownloader | None = None,
    youtube_downloader: FakeDownloader | None = None,
    **overrides: Any,
) -> TestClient:
    reviewer = cr.ClipReviewer(
        make_settings(**overrides),
        transport=gemini.transport(),
        sleep=_no_sleep,
        downloader=downloader or FakeDownloader(),
        youtube_downloader=youtube_downloader or FakeDownloader(),
    )
    app = cr.create_clip_app(lambda: reviewer)
    return TestClient(app)


def error_body(response: httpx.Response) -> dict[str, Any]:
    data = response.json()
    assert isinstance(data.get("detail"), dict), data
    return data["detail"]


# ---------------------------------------------------------------------------
# Link parsing
# ---------------------------------------------------------------------------
@pytest.mark.parametrize(
    "link",
    [
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
        "https://youtu.be/dQw4w9WgXcQ",
        "https://youtu.be/dQw4w9WgXcQ?si=abc",
        "https://www.youtube.com/shorts/dQw4w9WgXcQ?feature=share",
        "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
        "https://www.youtube.com/embed/dQw4w9WgXcQ",
        "https://www.youtube.com/live/dQw4w9WgXcQ",
        "youtube.com/watch?v=dQw4w9WgXcQ",
        "youtu.be/dQw4w9WgXcQ",
    ],
)
def test_parse_youtube_links(link: str) -> None:
    source = cr.parse_clip_url(link)
    assert source.kind == "youtube"
    assert source.url == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert source.youtube_id == "dQw4w9WgXcQ"


@pytest.mark.parametrize(
    "link",
    [
        "https://www.youtube.com/@somechannel",
        "https://www.youtube.com/playlist?list=PL123",
        "https://www.youtube.com/watch?v=short",
        "https://example.com/watch?v=dQw4w9WgXcQ",
        "",
    ],
)
def test_reject_bad_links(link: str) -> None:
    with pytest.raises(cr.ClipError) as info:
        cr.parse_clip_url(link)
    assert info.value.status_code == 422
    assert info.value.code in {"INVALID_CLIP_URL", "UNSUPPORTED_CLIP_SOURCE", "CLIP_URL_REQUIRED"}


@pytest.mark.parametrize(
    ("link", "kind", "url", "slug", "video"),
    [
        ("https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "twitch_clip", "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "AwkwardHelplessSalamanderSwiftRage", None),
        ("https://www.twitch.tv/huskerrs/clip/AwkwardHelplessSalamanderSwiftRage?filter=clips", "twitch_clip", "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "AwkwardHelplessSalamanderSwiftRage", None),
        ("https://clips.twitch.tv/embed?clip=AwkwardHelplessSalamanderSwiftRage&parent=localhost", "twitch_clip", "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "AwkwardHelplessSalamanderSwiftRage", None),
        ("https://www.twitch.tv/videos/1302227402", "twitch_vod", "https://www.twitch.tv/videos/1302227402", None, "1302227402"),
        ("https://www.twitch.tv/huskerrs/videos/1302227402", "twitch_vod", "https://www.twitch.tv/videos/1302227402", None, "1302227402"),
        ("https://www.twitch.tv/videos/1302227402?t=1h2m3s", "twitch_vod", "https://www.twitch.tv/videos/1302227402", None, "1302227402"),
        ("https://player.twitch.tv/?video=1302227402&parent=localhost", "twitch_vod", "https://www.twitch.tv/videos/1302227402", None, "1302227402"),
        ("https://player.twitch.tv/?clip=AwkwardHelplessSalamanderSwiftRage&parent=localhost", "twitch_clip", "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "AwkwardHelplessSalamanderSwiftRage", None),
        ("clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "twitch_clip", "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage", "AwkwardHelplessSalamanderSwiftRage", None),
    ],
)
def test_parse_twitch_links(link: str, kind: str, url: str, slug: str | None, video: str | None) -> None:
    source = cr.parse_clip_url(link)
    assert (source.kind, source.url, source.clip_slug, source.video_id) == (kind, url, slug, video)


def test_live_twitch_channel_parses_as_twitch_live() -> None:
    source = cr.parse_clip_url("https://www.twitch.tv/huskerrs")
    assert (source.kind, source.channel, source.url) == (
        "twitch_live",
        "huskerrs",
        "https://www.twitch.tv/huskerrs",
    )
    player = cr.parse_clip_url("https://player.twitch.tv/?channel=huskerrs&parent=localhost")
    assert (player.kind, player.channel) == ("twitch_live", "huskerrs")
    upper = cr.parse_clip_url("twitch.tv/Huskerrs/home")
    assert (upper.kind, upper.channel) == ("twitch_live", "huskerrs")
    # Same extra forms the panel accepts: raw channel name, go.twitch.tv, popout chat.
    for link in ("huskerrs", "https://go.twitch.tv/huskerrs", "https://www.twitch.tv/popout/huskerrs/chat"):
        extra = cr.parse_clip_url(link)
        assert (extra.kind, extra.channel) == ("twitch_live", "huskerrs"), link


# ---------------------------------------------------------------------------
# End-to-end: YouTube link -> Gemini -> normalized review
# ---------------------------------------------------------------------------
def test_youtube_review_sends_link_and_returns_stats() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)

    response = client.post(
        "/clip-review",
        json={
            "url": "https://youtu.be/dQw4w9WgXcQ",
            "game_hint": "Warzone",
            "player_hint": "ShadowStriker#8821",
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["status"] == "completed"
    assert body["review_id"].startswith("cr_")
    assert body["model"] == "gemini-3.8-flash"
    assert body["source"] == {
        "kind": "youtube",
        "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        "label": "YouTube video",
        "title": None,
        "duration_seconds": None,
        "video_id": "dQw4w9WgXcQ",
    }
    assert body["game"] == "Call of Duty: Warzone"
    assert body["category"] == "shooter"
    assert body["tracked_player"] == "ShadowStriker#8821"
    assert body["primary"] == {"label": "Kills", "value": "4"}
    assert [stat["label"] for stat in body["stats"]] == ["Kills", "Assists", "Deaths"]
    assert body["confidence"] == 0.86
    assert body["evidence"][0]["time"] == "0:42"
    assert isinstance(body["reviewed_in_ms"], int)

    # No Files API traffic for a YouTube URL.
    assert all("upload" not in req["path"] for req in gemini.requests)
    generate = [req for req in gemini.requests if req["path"].endswith(":generateContent")]
    assert len(generate) == 1
    request = generate[0]
    assert request["path"] == "/v1beta/models/gemini-3.8-flash:generateContent"
    assert request["headers"]["x-goog-api-key"] == "test-key"
    payload = request["json"]
    video_part, prompt_part = payload["contents"][0]["parts"]
    assert video_part == {
        "fileData": {"fileUri": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"},
        "mediaProcessing": "AUTO",
    }
    assert "Warzone" in prompt_part["text"]
    assert "ShadowStriker#8821" in prompt_part["text"]
    assert "Kills, Assists and Deaths" in prompt_part["text"]
    assert "Runs" in prompt_part["text"] and "baseball" in prompt_part["text"].lower()
    assert payload["systemInstruction"]["parts"][0]["text"].startswith("You are VANTA Clip Review")
    config = payload["generationConfig"]
    assert config["responseMimeType"] == "application/json"
    assert config["responseFormat"]["text"]["mimeType"] == "APPLICATION_JSON"
    schema = config["responseFormat"]["text"]["schema"]
    assert set(schema["required"]) == {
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
    }


def test_youtube_auto_detect_prompt_without_hints() -> None:
    gemini = FakeGemini(baseball_json())
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://www.youtube.com/shorts/dQw4w9WgXcQ"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["game"] == "MLB The Show 25"
    assert body["category"] == "sports"
    assert body["primary"] == {"label": "Runs", "value": "3"}
    prompt = gemini.requests[-1]["json"]["contents"][0]["parts"][1]["text"]
    assert "The user did not name the game" in prompt
    assert "point-of-view player" in prompt


# ---------------------------------------------------------------------------
# End-to-end: Twitch clip download -> Files API -> generate -> cleanup
# ---------------------------------------------------------------------------
def test_twitch_clip_downloads_uploads_reviews_and_deletes_file() -> None:
    gemini = FakeGemini(states=["PROCESSING", "PROCESSING", "ACTIVE"])
    downloader = FakeDownloader(payload=b"twitch-clip-bytes", title="Insane Warzone clutch", duration=42.0)
    client = make_client(gemini, downloader=downloader)

    response = client.post("/clip-review", json={"url": "https://www.twitch.tv/huskerrs/clip/AwkwardHelplessSalamanderSwiftRage"})
    assert response.status_code == 200, response.text
    body = response.json()

    assert body["source"]["kind"] == "twitch_clip"
    assert body["source"]["url"] == "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage"
    assert body["source"]["clip_slug"] == "AwkwardHelplessSalamanderSwiftRage"
    assert body["source"]["title"] == "Insane Warzone clutch"
    assert body["source"]["duration_seconds"] == 42.0
    assert body["source"]["label"] == "Twitch clip"

    # Downloader received the canonical clip URL + limits.
    assert downloader.calls[0]["url"] == "https://clips.twitch.tv/AwkwardHelplessSalamanderSwiftRage"
    assert downloader.calls[0]["max_seconds"] == 1200
    assert downloader.calls[0]["timeout"] == 30.0

    # Upload start -> bytes -> poll -> generate -> delete.
    start = next(req for req in gemini.requests if req["path"] == "/upload/v1beta/files")
    assert start["headers"]["x-goog-upload-protocol"] == "resumable"
    assert start["headers"]["x-goog-upload-command"] == "start"
    assert start["headers"]["x-goog-upload-header-content-length"] == str(len(b"twitch-clip-bytes"))
    assert start["headers"]["x-goog-upload-header-content-type"] == "video/mp4"
    assert start["json"] == {"file": {"display_name": "vanta-twitch clip"}}
    assert gemini.uploaded_bytes == b"twitch-clip-bytes"
    upload_req = next(req for req in gemini.requests if req["path"] == "/upload-session/abc123")
    assert upload_req["headers"]["x-goog-upload-command"] == "upload, finalize"
    assert upload_req["headers"]["x-goog-upload-offset"] == "0"
    assert upload_req["headers"]["content-length"] == str(len(b"twitch-clip-bytes"))

    polls = [req for req in gemini.requests if req["method"] == "GET" and req["path"] == "/v1beta/files/mock-1"]
    assert len(polls) == 3  # upload PROCESSING -> poll PROCESSING -> poll PROCESSING -> poll ACTIVE

    generate = next(req for req in gemini.requests if req["path"].endswith(":generateContent"))
    part = generate["json"]["contents"][0]["parts"][0]
    assert part["fileData"] == {"fileUri": "https://gemini.test/v1beta/files/mock-1", "mimeType": "video/mp4"}
    assert part["mediaProcessing"] == "AUTO"
    assert gemini.deleted == ["mock-1"]


def test_twitch_vod_uses_same_path() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://www.twitch.tv/videos/1302227402"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"]["kind"] == "twitch_vod"
    assert body["source"]["video_id"] == "1302227402"
    assert body["source"]["label"] == "Twitch VOD"


def test_twitch_download_failure_releases_nothing_to_gemini() -> None:
    gemini = FakeGemini()

    def broken(*_args: Any, **_kwargs: Any) -> cr.DownloadedClip:
        raise cr.ClipError(422, "CLIP_DOWNLOAD_FAILED", "Could not download this Twitch video.")

    client = make_client(gemini, downloader=broken)
    response = client.post("/clip-review", json={"url": "https://clips.twitch.tv/SomeClipSlug123"})
    assert response.status_code == 422
    assert error_body(response)["error"] == "CLIP_DOWNLOAD_FAILED"
    assert gemini.requests == []


def test_unsupported_download_format_is_reported() -> None:
    gemini = FakeGemini()
    downloader = FakeDownloader(filename="source.ts")
    client = make_client(gemini, downloader=downloader)
    response = client.post("/clip-review", json={"url": "https://www.twitch.tv/videos/1302227402"})
    assert response.status_code == 422
    detail = error_body(response)
    assert detail["error"] == "CLIP_FORMAT_UNSUPPORTED"
    assert "ffmpeg" in detail["message"]
    assert gemini.requests == []


# ---------------------------------------------------------------------------
# Upload endpoint (raw body, no multipart dependency)
# ---------------------------------------------------------------------------
def test_upload_reviews_video_bytes() -> None:
    gemini = FakeGemini(baseball_json())
    client = make_client(gemini)
    payload = b"\x00\x00\x00\x18ftypmp42fake-video"
    response = client.post(
        "/clip-review/upload",
        content=payload,
        headers={
            "Content-Type": "video/mp4",
            "X-Clip-Filename": "my%20mlb%20clip.mp4",
            "X-Clip-Game-Hint": "MLB%20The%20Show",
            "X-Clip-Player-Hint": "DingerKing",
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"]["kind"] == "upload"
    assert body["source"]["url"] is None
    assert body["source"]["label"] == "Uploaded video"
    assert body["source"]["title"] == "my mlb clip.mp4"
    assert body["source"]["size_mb"] == round(len(payload) / (1024 * 1024), 2)
    assert body["primary"] == {"label": "Runs", "value": "3"}
    assert gemini.uploaded_bytes == payload
    prompt = next(req for req in gemini.requests if req["path"].endswith(":generateContent"))["json"]["contents"][0]["parts"][1]["text"]
    assert "MLB The Show" in prompt
    assert "DingerKing" in prompt


def test_upload_accepts_known_extension_with_generic_content_type() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)
    response = client.post(
        "/clip-review/upload",
        content=b"mov-bytes",
        headers={"Content-Type": "application/octet-stream", "X-Clip-Filename": "capture.MOV"},
    )
    assert response.status_code == 200, response.text
    start = next(req for req in gemini.requests if req["path"] == "/upload/v1beta/files")
    assert start["headers"]["x-goog-upload-header-content-type"] == "video/quicktime"


def test_upload_rejects_bad_type_empty_and_oversize() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)

    bad = client.post("/clip-review/upload", content=b"zip", headers={"Content-Type": "application/zip", "X-Clip-Filename": "archive.zip"})
    assert bad.status_code == 415
    assert error_body(bad)["error"] == "UNSUPPORTED_VIDEO_TYPE"

    empty = client.post("/clip-review/upload", content=b"", headers={"Content-Type": "video/mp4", "X-Clip-Filename": "empty.mp4"})
    assert empty.status_code == 422
    assert error_body(empty)["error"] == "CLIP_EMPTY"

    small = make_client(FakeGemini(), upload_limit_mb=1)
    too_big = small.post(
        "/clip-review/upload",
        content=b"x" * (1024 * 1024 + 10),
        headers={"Content-Type": "video/mp4", "X-Clip-Filename": "big.mp4"},
    )
    assert too_big.status_code == 413
    assert error_body(too_big)["error"] == "CLIP_TOO_LARGE"
    assert gemini.requests == []


# ---------------------------------------------------------------------------
# Configuration + error mapping
# ---------------------------------------------------------------------------
def test_health_and_unconfigured_state(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        cr.clip_ocr,
        "ocr_status",
        lambda backend="easyocr": {"ready": False, "backend": backend, "missing": ["easyocr"]},
    )
    gemini = FakeGemini()
    client = make_client(gemini, api_key=None, ocr_enabled=False)
    health = client.get("/clip-review/health")
    assert health.status_code == 200
    data = health.json()
    assert data["configured"] is False
    assert data["ai_configured"] is False
    assert data["ocr_ready"] is False
    assert data["model"] == "gemini-3.8-flash"
    assert data["downloader"] in {"yt-dlp", "missing"}
    assert data["upload_limit_mb"] == 200
    assert data["engines"] == ["auto", "ocr", "gemini"]

    # No Gemini key and the local reader is off: clear "not installed" error, never a silent Gemini call.
    review = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert review.status_code == 503
    assert error_body(review)["error"] == "OCR_NOT_INSTALLED"
    assert "CLIP_REVIEW_OCR_ENABLED=0" in error_body(review)["message"]

    upload = client.post("/clip-review/upload", content=b"abc", headers={"Content-Type": "video/mp4"})
    assert upload.status_code == 503
    assert error_body(upload)["error"] == "OCR_NOT_INSTALLED"

    # Asking for Gemini explicitly without a key keeps the Gemini setup message.
    gemini_only = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "engine": "gemini"})
    assert gemini_only.status_code == 503
    assert error_body(gemini_only)["error"] == "AI_REVIEWER_NOT_CONFIGURED"
    assert gemini.requests == []


def test_health_configured() -> None:
    client = make_client(FakeGemini())
    data = client.get("/clip-review/health").json()
    assert data["configured"] is True
    assert data["ai_configured"] is True
    assert data["ocr_ready"] is False
    assert data["supported_sources"] == ["youtube", "twitch_clip", "twitch_vod", "twitch_live", "upload"]
    assert data["max_twitch_seconds"] == 1200


@pytest.mark.parametrize(
    ("status", "payload", "expected_status", "expected_code"),
    [
        (429, {"error": {"code": 429, "message": "Resource has been exhausted (quota)."}}, 429, "AI_RATE_LIMITED"),
        (400, {"error": {"code": 400, "message": "API key not valid. Please pass a valid API key."}}, 502, "AI_AUTH_FAILED"),
        (403, {"error": {"code": 403, "message": "Permission denied"}}, 502, "AI_AUTH_FAILED"),
        (400, {"error": {"code": 400, "message": "Unable to process input: YouTube video is private."}}, 422, "CLIP_UNREADABLE"),
        (404, {"error": {"code": 404, "message": "models/nope is not found"}}, 502, "AI_MODEL_UNAVAILABLE"),
        (503, {"error": {"code": 503, "message": "The model is overloaded."}}, 502, "AI_UPSTREAM_ERROR"),
        (400, {"error": {"code": 400, "message": "User location is not supported for the API use."}}, 502, "AI_REGION_UNSUPPORTED"),
    ],
)
def test_gemini_errors_are_mapped(status: int, payload: dict[str, Any], expected_status: int, expected_code: str) -> None:
    client = make_client(FakeGemini(generate_error=(status, payload)))
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == expected_status
    assert error_body(response)["error"] == expected_code


def test_live_channel_with_gemini_is_rejected_before_calling_gemini() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://www.twitch.tv/huskerrs"})
    assert response.status_code == 422
    detail = error_body(response)
    assert detail["error"] == "TWITCH_LIVE_NEEDS_LOCAL_READER"
    assert "local reader" in detail["message"].lower()
    assert gemini.requests == []


def test_retry_without_media_processing_when_model_rejects_it() -> None:
    gemini = FakeGemini(require_bare_media_part=True)
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == 200, response.text
    assert gemini.generate_calls == 2
    retried = [req for req in gemini.requests if req["path"].endswith(":generateContent")][-1]
    assert "mediaProcessing" not in retried["json"]["contents"][0]["parts"][0]


def test_fenced_and_thought_parts_are_handled() -> None:
    fenced = "```json\n" + json.dumps(shooter_json()) + "\n```"
    gemini = FakeGemini(text=fenced)
    # Also confirm thought parts are ignored: patch the mock response through a custom transport wrapper.
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == 200, response.text
    assert response.json()["primary"] == {"label": "Kills", "value": "4"}

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"thought": True, "text": "Let me look at the kill feed..."},
                                {"text": json.dumps(baseball_json())},
                            ]
                        },
                        "finishReason": "STOP",
                    }
                ]
            },
        )

    reviewer = cr.ClipReviewer(make_settings(), transport=httpx.MockTransport(handler), sleep=_no_sleep)
    app = cr.create_clip_app(lambda: reviewer)
    response = TestClient(app).post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == 200, response.text
    assert response.json()["game"] == "MLB The Show 25"


@pytest.mark.parametrize(
    ("text", "finish", "code"),
    [
        ("not json at all", "STOP", "AI_BAD_RESPONSE"),
        ("", "MAX_TOKENS", "AI_BAD_RESPONSE"),
        ("", "SAFETY", "AI_BLOCKED"),
    ],
)
def test_bad_model_answers_are_reported(text: str, finish: str, code: str) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"candidates": [{"content": {"parts": ([{"text": text}] if text else [])}, "finishReason": finish}]},
        )

    reviewer = cr.ClipReviewer(make_settings(), transport=httpx.MockTransport(handler), sleep=_no_sleep)
    app = cr.create_clip_app(lambda: reviewer)
    response = TestClient(app).post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == 502
    assert error_body(response)["error"] == code


def test_network_failure_is_reported_as_unreachable() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route", request=request)

    reviewer = cr.ClipReviewer(make_settings(), transport=httpx.MockTransport(handler), sleep=_no_sleep)
    app = cr.create_clip_app(lambda: reviewer)
    response = TestClient(app).post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert response.status_code == 502
    assert error_body(response)["error"] == "AI_UNREACHABLE"


# ---------------------------------------------------------------------------
# Normalization + downloader helpers
# ---------------------------------------------------------------------------
def test_normalize_review_edge_cases() -> None:
    result = cr.normalize_review(
        {
            "game": "  MLB   The Show 25 ",
            "category": "SPORTS",
            "detail": "Baseball",
            "tracked_player": "",
            "answer": "",
            "primary": {"label": "Runs", "value": 3},
            "stats": [
                {"label": "Hits", "value": 5},
                {"label": "Runs", "value": 3},
                {"label": "Hits", "value": 9},
                {"label": "", "value": "1"},
            ],
            "evidence": [{"time": "", "note": " Scorebug shows 3 runs "}, {"time": "0:01", "note": ""}],
            "confidence": 4.2,
            "caveats": "None.",
        },
        {"reviewed_in_ms": 12, "model": "gemini-3.8-flash", "source": {"kind": "upload"}},
    )
    assert result["game"] == "MLB The Show 25"
    assert result["category"] == "sports"
    assert result["detail"] == "baseball"
    assert result["tracked_player"] == "POV player"
    assert result["answer"] == "Runs: 3."
    assert result["primary"] == {"label": "Runs", "value": "3"}
    assert result["stats"] == [{"label": "Runs", "value": "3"}, {"label": "Hits", "value": "5"}]
    assert result["evidence"] == [{"time": "—", "note": "Scorebug shows 3 runs"}]
    assert result["confidence"] == 1.0
    assert result["caveats"] == ""

    fallback = cr.normalize_review({}, {"reviewed_in_ms": 1, "model": "m", "source": {}})
    assert fallback["primary"] == {"label": "Result", "value": "Not shown"}
    assert fallback["stats"] == [fallback["primary"]]
    assert fallback["confidence"] == 0.0
    assert fallback["category"] == "other"


def test_download_twitch_clip_uses_ytdlp_metadata_and_file(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Clutch clip", "duration": 42.5, "is_live": False}))
        Path(str(tmp_path / "source.mp4")).write_bytes(b"video-bytes")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)

    clip = cr.download_twitch_clip("https://clips.twitch.tv/SomeClipSlug123", tmp_path, max_seconds=1200, timeout=30.0)
    assert clip.path.name == "source.mp4"
    assert clip.title == "Clutch clip"
    assert clip.duration_seconds == 42.5
    assert len(calls) == 2
    assert calls[0][-1] == "https://clips.twitch.tv/SomeClipSlug123"
    assert "-J" in calls[0]
    assert "best[ext=mp4][height<=1080]" in " ".join(calls[1])
    assert str(tmp_path / "source.%(ext)s") in calls[1]


def test_download_twitch_clip_rejects_long_videos(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class Run:
        returncode = 0
        stdout = json.dumps({"title": "Long VOD", "duration": 4000, "is_live": False})
        stderr = ""

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", lambda *_args, **_kwargs: Run())
    with pytest.raises(cr.ClipError) as info:
        cr.download_twitch_clip("https://www.twitch.tv/videos/1302227402", tmp_path, max_seconds=1200, timeout=30.0)
    assert info.value.code == "CLIP_TOO_LONG"
    assert "20 minutes" in info.value.message
    assert "start time" in info.value.message.lower()


def test_download_twitch_clip_start_time_cuts_one_short_section(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Long VOD", "duration": 4000.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"section")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    clip = cr.download_twitch_clip(
        "https://www.twitch.tv/videos/1302227402", tmp_path, max_seconds=120, timeout=30.0, start_seconds=300
    )
    assert clip.path.name == "source.mp4"
    assert clip.duration_seconds == 4000.0
    download_cmd = calls[-1]
    assert download_cmd[download_cmd.index("--download-sections") + 1] == "*0:05:00-0:07:00"
    assert "--force-keyframes-at-cuts" in download_cmd

    before = len(calls)
    with pytest.raises(cr.ClipError) as info:
        cr.download_twitch_clip(
            "https://www.twitch.tv/videos/1302227402", tmp_path, max_seconds=120, timeout=30.0, start_seconds=4000
        )
    assert info.value.code == "CLIP_START_OUT_OF_RANGE"
    assert "1:06:40" in info.value.message
    # Only the metadata probe ran; the range is rejected before the download call.
    assert len(calls) == before + 1
    assert "-J" in calls[-1]


def test_download_twitch_live_channel_resolves_vod_and_cuts_start_stop(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(
                0,
                json.dumps(
                    {
                        "_type": "video",
                        "id": "v2966031387",
                        "title": "Live ranked grind",
                        "duration": 3600.0,
                        "is_live": True,
                        "live_status": "is_live",
                        "webpage_url": "https://www.twitch.tv/videos/2966031387",
                    }
                ),
            )
        (tmp_path / "source.mp4").write_bytes(b"live-section")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)

    clip = cr.download_twitch_clip(
        "https://www.twitch.tv/huskerrs",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=600,
        end_seconds=720,
        live_channel=True,
    )
    meta_cmd = calls[0]
    assert "--live-from-start" in meta_cmd and "-J" in meta_cmd
    download_cmd = calls[-1]
    assert download_cmd[-1] == "https://www.twitch.tv/videos/2966031387"
    assert download_cmd[download_cmd.index("--download-sections") + 1] == "*0:10:00-0:12:00"
    assert clip.video_id == "2966031387"
    assert clip.duration_seconds == 3600.0
    assert (clip.read_start_seconds, clip.read_end_seconds) == (600.0, 720.0)
    assert (clip.selected_start_seconds, clip.selected_end_seconds) == (600.0, 720.0)
    assert clip.partial_segment is False

    # A full game part longer than the local limit downloads only its end (last 2:00 before the stop).
    tail = cr.download_twitch_clip(
        "https://www.twitch.tv/huskerrs",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=600,
        end_seconds=2400,
        live_channel=True,
    )
    tail_cmd = calls[-1]
    assert tail_cmd[tail_cmd.index("--download-sections") + 1] == "*0:38:00-0:40:00"
    assert (tail.read_start_seconds, tail.read_end_seconds) == (2280.0, 2400.0)
    assert (tail.selected_start_seconds, tail.selected_end_seconds) == (600.0, 2400.0)
    assert tail.partial_segment is True

    # An in-progress Twitch VOD ignores a section that starts at 0, so use a tiny non-zero start.
    first = cr.download_twitch_clip(
        "https://www.twitch.tv/huskerrs",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=0,
        end_seconds=60,
        live_channel=True,
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0.001-60"
    assert (first.read_start_seconds, first.read_end_seconds) == (0.0, 60.0)
    assert first.partial_segment is False


def test_download_twitch_live_channel_offline_no_vod_and_missing_times(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(
        cr.subprocess,
        "run",
        lambda *_a, **_k: Run(1, stderr="ERROR: [twitch:live] huskerrs: The channel is not currently live"),
    )
    with pytest.raises(cr.ClipError) as offline:
        cr.download_twitch_clip(
            "https://www.twitch.tv/huskerrs", tmp_path, max_seconds=120, timeout=30.0, live_channel=True
        )
    assert offline.value.code == "TWITCH_CHANNEL_OFFLINE"
    assert "VOD" in offline.value.message or "Past Broadcasts" in offline.value.message

    calls: list[list[str]] = []

    def no_vod_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        return Run(0, json.dumps({"title": "Live", "duration": 3600.0, "is_live": True}))

    monkeypatch.setattr(cr.subprocess, "run", no_vod_run)
    with pytest.raises(cr.ClipError) as no_vod:
        cr.download_twitch_clip(
            "https://www.twitch.tv/huskerrs",
            tmp_path,
            max_seconds=120,
            timeout=30.0,
            start_seconds=600,
            end_seconds=720,
            live_channel=True,
        )
    assert no_vod.value.code == "TWITCH_VOD_UNAVAILABLE"
    assert len(calls) == 1  # only the metadata probe ran

    def live_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        return Run(
            0,
            json.dumps(
                {
                    "_type": "video",
                    "id": "v2966031387",
                    "title": "Live",
                    "duration": 3600.0,
                    "is_live": True,
                    "webpage_url": "https://www.twitch.tv/videos/2966031387",
                }
            ),
        )

    calls.clear()
    monkeypatch.setattr(cr.subprocess, "run", live_run)
    with pytest.raises(cr.ClipError) as missing:
        cr.download_twitch_clip(
            "https://www.twitch.tv/huskerrs", tmp_path, max_seconds=120, timeout=30.0, live_channel=True
        )
    assert missing.value.code == "TWITCH_TIME_REQUIRED"
    assert "start time" in missing.value.message.lower() and "1:00:00" in missing.value.message
    assert len(calls) == 1  # rejected before the download call


def test_download_twitch_in_progress_vod_is_allowed_and_avoids_zero_start(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(
                0,
                json.dumps(
                    {
                        "_type": "video",
                        "id": "v2966031387",
                        "title": "Live VOD",
                        "duration": 3600.0,
                        "is_live": True,
                        "live_status": "is_live",
                        "webpage_url": "https://www.twitch.tv/videos/2966031387",
                    }
                ),
            )
        (tmp_path / "source.mp4").write_bytes(b"vod-section")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    clip = cr.download_twitch_clip(
        "https://www.twitch.tv/videos/2966031387",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=0,
        end_seconds=60,
    )
    assert "--live-from-start" not in calls[0]  # direct VOD links do not need it
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0.001-60"
    assert clip.video_id == "2966031387"
    assert (clip.read_start_seconds, clip.read_end_seconds) == (0.0, 60.0)


def test_download_twitch_clip_reports_missing_downloader(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: None)
    with pytest.raises(cr.ClipError) as info:
        cr.download_twitch_clip("https://clips.twitch.tv/SomeClipSlug123", tmp_path)
    assert info.value.status_code == 503
    assert info.value.code == "CLIP_DOWNLOADER_MISSING"


def test_download_twitch_clip_reports_metadata_failure(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    class Run:
        returncode = 1
        stdout = ""
        stderr = "ERROR: This clip does not exist"

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", lambda *_args, **_kwargs: Run())
    with pytest.raises(cr.ClipError) as info:
        cr.download_twitch_clip("https://clips.twitch.tv/GoneClip123", tmp_path)
    assert info.value.status_code == 422
    assert info.value.code == "CLIP_DOWNLOAD_FAILED"


def test_build_prompt_includes_stat_rules_for_sports() -> None:
    prompt = cr.build_prompt(None, None)
    lowered = prompt.lower()
    for needle in ("kills", "assists", "deaths", "runs", "mlb the show", "rbis", "points", "goals", "not shown"):
        assert needle in lowered, needle
    hinted = cr.build_prompt("MLB The Show", "DingerKing")
    assert '"MLB The Show"' in hinted
    assert '"DingerKing"' in hinted


def test_settings_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GEMINI_API_KEY", "  secret-key  ")
    monkeypatch.setenv("GEMINI_MODEL", "models/gemini-3.6-flash")
    monkeypatch.setenv("GEMINI_API_BASE", "https://example.test/")
    monkeypatch.setenv("CLIP_REVIEW_UPLOAD_LIMIT_MB", "50")
    monkeypatch.setenv("CLIP_REVIEW_MAX_TWITCH_SECONDS", "600")
    monkeypatch.setenv("CLIP_REVIEW_TIMEOUT_SECONDS", "120")
    monkeypatch.setenv("CLIP_REVIEW_DOWNLOAD_TIMEOUT_SECONDS", "90")
    monkeypatch.setenv("YTDLP_BIN", "/opt/bin/yt-dlp")
    monkeypatch.setenv("CLIP_REVIEW_OCR_ENABLED", "0")
    monkeypatch.setenv("CLIP_REVIEW_OCR_BACKEND", "EasyOCR")
    monkeypatch.setenv("CLIP_REVIEW_OCR_LANGUAGES", "en,es")
    monkeypatch.setenv("CLIP_REVIEW_OCR_GPU", "1")
    monkeypatch.setenv("CLIP_REVIEW_OCR_SAMPLE_FPS", "3")
    monkeypatch.setenv("CLIP_REVIEW_OCR_MAX_SECONDS", "90")
    monkeypatch.setenv("CLIP_REVIEW_OCR_STABLE_FRAMES", "4")
    monkeypatch.setenv("GAMES_CONFIG_PATH", "/tmp/custom-games.json")
    monkeypatch.setenv("YTDLP_COOKIES_FILE", "/tmp/cookies.txt")
    monkeypatch.setenv("YTDLP_PROXY", "http://127.0.0.1:8888")
    settings = cr.ClipSettings.from_env()
    assert settings.api_key == "secret-key"
    assert settings.model == "gemini-3.6-flash"
    assert settings.api_base == "https://example.test"
    assert settings.upload_limit_mb == 50
    assert settings.max_twitch_seconds == 600
    assert settings.timeout_seconds == 120.0
    assert settings.download_timeout_seconds == 90.0
    assert settings.ytdlp_bin == "/opt/bin/yt-dlp"
    assert settings.ocr_enabled is False
    assert settings.ocr_backend == "easyocr"
    assert settings.ocr_languages == "en,es"
    assert settings.ocr_gpu is True
    assert settings.ocr_sample_fps == 3.0
    assert settings.ocr_max_seconds == 90.0
    assert settings.ocr_stable_frames == 4
    assert settings.games_config_path == "/tmp/custom-games.json"
    assert settings.ytdlp_cookies_file == "/tmp/cookies.txt"
    assert settings.ytdlp_proxy == "http://127.0.0.1:8888"

    monkeypatch.delenv("GEMINI_API_KEY")
    monkeypatch.setenv("GOOGLE_API_KEY", "fallback-key")
    assert cr.ClipSettings.from_env().api_key == "fallback-key"


def test_settings_from_env_reads_service_dotenv(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """The standalone `uvicorn clip_review:app` must pick up GEMINI_API_KEY from ai-referee/.env."""
    import config

    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("GOOGLE_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_MODEL", raising=False)
    monkeypatch.setattr(config, "SERVICE_DIR", tmp_path)
    (tmp_path / ".env").write_text("GEMINI_API_KEY=dotenv-key\nGEMINI_MODEL=gemini-test-model\n", encoding="utf-8")
    try:
        settings = cr.ClipSettings.from_env()
        assert settings.api_key == "dotenv-key"
        assert settings.model == "gemini-test-model"

        # Real environment variables win over .env values.
        monkeypatch.setenv("GEMINI_API_KEY", "real-env-key")
        assert cr.ClipSettings.from_env().api_key == "real-env-key"
    finally:
        for name in ("GEMINI_API_KEY", "GEMINI_MODEL", "GOOGLE_API_KEY"):
            os.environ.pop(name, None)


def test_raw_numeric_twitch_vod_id_is_accepted() -> None:
    source = cr.parse_clip_url("1302227402")
    assert source.kind == "twitch_vod"
    assert source.url == "https://www.twitch.tv/videos/1302227402"
    assert source.video_id == "1302227402"


def test_ffmpeg_location_uses_system_ffmpeg_when_present(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cr.shutil, "which", lambda name: "/usr/bin/ffmpeg" if name == "ffmpeg" else None)
    assert cr._ffmpeg_location_args() == []


def test_ffmpeg_location_falls_back_to_imageio_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    import types

    monkeypatch.setattr(cr.shutil, "which", lambda _name: None)
    fake = types.ModuleType("imageio_ffmpeg")
    fake.get_ffmpeg_exe = lambda: "/opt/imageio/ffmpeg-linux"  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "imageio_ffmpeg", fake)
    assert cr._ffmpeg_location_args() == ["--ffmpeg-location", "/opt/imageio/ffmpeg-linux"]


def test_ffmpeg_location_empty_without_any_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(cr.shutil, "which", lambda _name: None)
    monkeypatch.setitem(sys.modules, "imageio_ffmpeg", None)
    assert cr._ffmpeg_location_args() == []


def test_download_passes_ffmpeg_location_to_ytdlp(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[list[str]] = []

    def fake_run(cmd: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        calls.append(cmd)
        if "-J" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"title": "VOD", "duration": 90}), stderr="")
        (tmp_path / "source.mp4").write_bytes(b"video-bytes")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr, "_ffmpeg_location_args", lambda: ["--ffmpeg-location", "/opt/ffmpeg"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    clip = cr.download_twitch_clip("https://www.twitch.tv/videos/1302227402", tmp_path, max_seconds=600, timeout=30)
    assert clip.path.name == "source.mp4"
    download_cmd = calls[-1]
    assert download_cmd[download_cmd.index("--ffmpeg-location") + 1] == "/opt/ffmpeg"
    assert "-J" not in download_cmd


# ---------------------------------------------------------------------------
# Free local OCR reader (no API key)
# ---------------------------------------------------------------------------
def _ocr_ready(monkeypatch: pytest.MonkeyPatch, ready: bool = True) -> None:
    monkeypatch.setattr(
        cr.clip_ocr,
        "ocr_status",
        lambda backend="easyocr": {"ready": ready, "backend": backend, "missing": [] if ready else ["easyocr"]},
    )


def _warzone_raw(**overrides: Any) -> dict[str, Any]:
    raw: dict[str, Any] = {
        "game": "Call of Duty: Warzone",
        "category": "shooter",
        "detail": "battle royale",
        "tracked_player": "POV player",
        "answer": "You had 19 kills, finished #3 and completed 2 contracts in this clip.",
        "primary": {"label": "Kills", "value": "19"},
        "stats": [
            {"label": "Kills", "value": "19"},
            {"label": "Placement", "value": "#3"},
            {"label": "Contracts", "value": "2"},
            {"label": "Deaths", "value": "4"},
            {"label": "Damage", "value": "3120"},
        ],
        "evidence": [{"time": "0:38", "note": "HUD kills counter: 19"}],
        "confidence": 0.85,
        "caveats": "",
    }
    raw.update(overrides)
    return raw


class FakeOcr:
    """In-process stand-in for clip_ocr.read_clip_with_local_ocr (no EasyOCR/OpenCV needed in tests)."""

    def __init__(
        self,
        raw: dict[str, Any] | None = None,
        *,
        error: Exception | None = None,
        duration: float = 39.1,
        frames: int = 78,
    ) -> None:
        self.raw = raw if raw is not None else _warzone_raw()
        self.error = error
        self.duration = duration
        self.frames = frames
        self.calls: list[dict[str, Any]] = []

    def __call__(
        self,
        path: Any,
        template_key: str,
        *,
        player_name: str | None = None,
        options: Any = None,
        config: Any = None,
        slot_held: bool = False,
    ) -> Any:
        from pathlib import Path as _Path

        file_path = _Path(path)
        self.calls.append(
            {
                "path": file_path,
                "exists": file_path.exists(),
                "template_key": template_key,
                "player_name": player_name,
                "options": options,
                "config": config,
                "slot_held": slot_held,
            }
        )
        if self.error is not None:
            raise self.error
        window = None
        if options is not None:
            window = cr.clip_ocr._plan_ocr_window(
                self.duration,
                max_seconds=float(options.max_seconds or 120.0),
                start_seconds=options.start_seconds,
                end_seconds=options.end_seconds,
            )
        partial = (window.partial_segment if window is not None else False) or bool(
            getattr(options, "partial_segment", False)
        )
        return cr.clip_ocr.LocalOcrOutcome(
            raw=dict(self.raw),
            duration_seconds=self.duration,
            frames_read=self.frames,
            read_start_seconds=window.read_start if window is not None else None,
            read_end_seconds=window.read_end if window is not None else None,
            selected_start_seconds=window.selected_start if window is not None else None,
            selected_end_seconds=window.selected_end if window is not None else None,
            partial_segment=partial,
        )


def test_ocr_template_lookup_and_games() -> None:
    config = cr.clip_ocr.load_games_config()
    assert cr.clip_ocr.resolve_template("Warzone", config) == "warzone"
    assert cr.clip_ocr.resolve_template("Call of Duty: Warzone", config) == "warzone"
    assert cr.clip_ocr.resolve_template("fortnite", config) == "fortnite"
    assert cr.clip_ocr.resolve_template("Rainbow 6 Siege", config) == "rainbow_six_siege"
    assert cr.clip_ocr.resolve_template("NBA 2K", config) == "nba_2k"
    assert cr.clip_ocr.resolve_template("NBA2K26", config) == "nba_2k"
    assert cr.clip_ocr.resolve_template("MLB The Show", config) == "mlb_the_show"
    assert cr.clip_ocr.resolve_template("MLB The Show 26", config) == "mlb_the_show"
    assert cr.clip_ocr.resolve_template("Madden 27", config) == "madden_nfl"
    assert cr.clip_ocr.resolve_template("EA FC / FIFA", config) == "ea_fc_fifa"
    assert cr.clip_ocr.resolve_template("College Football 27", config) == "college_football"
    assert cr.clip_ocr.resolve_template("NHL 26", config) == "nhl"
    assert cr.clip_ocr.resolve_template("eFootball", config) == "efootball"
    assert cr.clip_ocr.resolve_template("Apex Legends", config) == "apex_legends"
    assert cr.clip_ocr.resolve_template("Valorant", config) == "valorant"
    assert cr.clip_ocr.resolve_template("Counter-Strike 2", config) == "counter_strike_2"
    assert cr.clip_ocr.resolve_template("CS2", config) == "counter_strike_2"
    assert cr.clip_ocr.resolve_template("Halo Infinite", config) == "halo"
    assert cr.clip_ocr.resolve_template("Rocket League", config) == "rocket_league"
    assert cr.clip_ocr.resolve_template("Mario Kart 8 Deluxe", config) == "mario_kart"
    assert cr.clip_ocr.resolve_template("Tekken 8", config) == "tekken"
    assert cr.clip_ocr.resolve_template("Street Fighter 6", config) == "street_fighter"
    assert cr.clip_ocr.resolve_template("PGA Tour 2K", config) is None
    assert cr.clip_ocr.resolve_template("", config) is None
    keys = [item["key"] for item in cr.clip_ocr.ocr_games(config)]
    assert keys == [
        "mlb_the_show",
        "nba_2k",
        "madden_nfl",
        "ea_fc_fifa",
        "college_football",
        "nhl",
        "efootball",
        "warzone",
        "fortnite",
        "apex_legends",
        "rainbow_six_siege",
        "valorant",
        "counter_strike_2",
        "halo",
        "rocket_league",
        "mario_kart",
        "tekken",
        "street_fighter",
    ]
    assert cr.clip_ocr.model_label("EasyOCR") == "local-ocr:easyocr"


def test_every_dropdown_game_has_a_local_template() -> None:
    """Each game name from the panel's GAME list resolves to a template with its key ROIs."""
    config = cr.clip_ocr.load_games_config()
    dropdown = [
        "MLB The Show", "NBA 2K", "Madden NFL", "EA FC / FIFA", "College Football", "NHL", "eFootball",
        "Warzone", "Fortnite", "Apex Legends", "Rainbow Six Siege", "Valorant", "Counter-Strike 2", "Halo",
        "Rocket League", "Mario Kart", "Tekken", "Street Fighter",
    ]
    for name in dropdown:
        key = cr.clip_ocr.resolve_template(name, config)
        assert key, name
        meta = cr.clip_ocr.GAME_META[key]
        assert meta[0] == name
        if key != "warzone":  # Warzone's display name is "Call of Duty: Warzone"
            assert config["games"][key]["display_name"] == name
    sports = ["mlb_the_show", "nba_2k", "madden_nfl", "ea_fc_fifa", "college_football", "nhl", "efootball"]
    for key in sports:
        team_score = config["games"][key]["team_score"]
        assert team_score["enabled"] is True
        assert "(?P<left_score>" in team_score["pattern"]
        assert "(?P<right>[A-Za-z]" in team_score["pattern"]
    assert config["games"]["mario_kart"]["static_counters"][0]["metric"] == "placement"
    assert config["games"]["rocket_league"]["placement_from_result"] == {"victory": 1, "defeat": 2}
    for key in ("tekken", "street_fighter"):
        assert {c["metric"] for c in config["games"][key]["static_counters"]} == {"round_score", "opponent_round_score"}
    for key in ("valorant", "counter_strike_2", "halo"):
        assert config["games"][key]["scoreboard"]["enabled"] is True
    assert config["games"]["apex_legends"]["static_counters"][0]["metric"] == "kills"


def test_warzone_template_uses_calibrated_kills_counter() -> None:
    warzone = cr.clip_ocr.load_games_config()["games"]["warzone"]
    counters = {item["metric"]: item for item in warzone["static_counters"]}
    # Live placement is not on the Warzone HUD; it comes from the end screen or the After-Action Report.
    assert set(counters) == {"kills"}
    assert counters["kills"]["roi"] == {"x": 0.895, "y": 0.116, "w": 0.042, "h": 0.048}
    assert counters["kills"]["preprocess"]["upscale"] == 4.0
    assert "contract_complete" in warzone["event_banners"]
    assert warzone["scoreboard"]["final_signal"] is True


def test_health_reports_free_local_reader_without_key(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    client = make_client(FakeGemini(), api_key=None, ocr_enabled=True)
    data = client.get("/clip-review/health").json()
    assert data["configured"] is True
    assert data["ai_configured"] is False
    assert data["ocr_ready"] is True
    assert data["ocr_backend"] == "easyocr"
    assert data["ocr_max_seconds"] == 120.0
    assert [item["label"] for item in data["ocr_games"]] == [
        "MLB The Show",
        "NBA 2K",
        "Madden NFL",
        "EA FC / FIFA",
        "College Football",
        "NHL",
        "eFootball",
        "Warzone",
        "Fortnite",
        "Apex Legends",
        "Rainbow Six Siege",
        "Valorant",
        "Counter-Strike 2",
        "Halo",
        "Rocket League",
        "Mario Kart",
        "Tekken",
        "Street Fighter",
    ]
    assert data["engines"] == ["auto", "ocr", "gemini"]

    # No key + local reader ready + no game yet: ask for one of the OCR games, do not fail as "not configured".
    review = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert review.status_code == 422
    assert error_body(review)["error"] == "OCR_GAME_REQUIRED"

    unsupported = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "PGA Tour 2K"})
    assert unsupported.status_code == 422
    detail = error_body(unsupported)
    assert detail["error"] == "OCR_GAME_NOT_SUPPORTED"
    assert "Warzone" in detail["message"]


def test_auto_prefers_local_reader_for_supported_game(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr()
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    downloader = FakeDownloader(payload=b"twitch-clip-bytes", title="Warzone clip", duration=39.1)
    client = make_client(
        gemini,
        downloader=downloader,
        ocr_enabled=True,
        ocr_sample_fps=2.5,
        ocr_max_seconds=90.0,
        ocr_stable_frames=3,
        ocr_languages="en",
    )

    response = client.post(
        "/clip-review",
        json={
            "url": "https://clips.twitch.tv/MuddyRenownedDugongPraiseIt-9iQ7uILijff_C-PK",
            "game_hint": "Warzone",
            "player_hint": "Amara",
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "ocr"
    assert body["model"] == "local-ocr:easyocr"
    assert body["primary"] == {"label": "Kills", "value": "19"}
    assert body["source"]["kind"] == "twitch_clip"
    assert body["source"]["clip_slug"] == "MuddyRenownedDugongPraiseIt-9iQ7uILijff_C-PK"
    assert body["source"]["title"] == "Warzone clip"
    assert body["source"]["duration_seconds"] == 39.1
    assert body["stats"][1] == {"label": "Placement", "value": "#3"}
    assert gemini.requests == []  # Gemini is not called when the local reader handles the clip.
    assert len(fake.calls) == 1
    call = fake.calls[0]
    assert call["template_key"] == "warzone"
    assert call["player_name"] == "Amara"
    assert call["exists"] is True  # the downloaded temp file is still on disk while OCR reads it
    assert call["options"].sample_fps == 2.5
    assert call["options"].max_seconds == 90.0
    assert call["options"].stable_frames == 3
    assert call["slot_held"] is True  # the reviewer reserved the OCR slot before downloading
    # Local reading limits the download to the OCR length cap (90s here).
    assert downloader.calls[0]["max_seconds"] == 90


def test_engine_gemini_uses_ai_even_when_local_reader_is_ready(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr()
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    client = make_client(gemini, ocr_enabled=True)
    response = client.post(
        "/clip-review",
        json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "Warzone", "engine": "gemini"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "gemini"
    assert body["model"] == "gemini-3.8-flash"
    assert fake.calls == []
    assert gemini.generate_calls == 1


def test_auto_without_ai_key_uses_local_reader_for_youtube(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(tracked_player="Amara"))
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    youtube = FakeDownloader(filename="source.mp4", payload=b"yt-bytes", title="Warzone Ranked", duration=39.0)
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=60.0),
        transport=gemini.transport(),
        sleep=_no_sleep,
        downloader=FakeDownloader(),
        youtube_downloader=youtube,
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    response = client.post("/clip-review", json={"url": "https://www.youtube.com/shorts/dQw4w9WgXcQ", "game_hint": "Warzone"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "ocr"
    assert body["source"]["kind"] == "youtube"
    assert body["source"]["video_id"] == "dQw4w9WgXcQ"
    assert body["source"]["url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert body["source"]["title"] == "Warzone Ranked"
    assert youtube.calls[0]["max_seconds"] == 60
    assert youtube.calls[0]["start_seconds"] is None
    assert gemini.requests == []


def test_auto_with_start_time_reads_short_part_of_long_youtube(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=120.0)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    youtube = FakeDownloader(filename="source.mp4", payload=b"yt-part", title="Long Warzone VOD", duration=900.0)
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=120.0),
        transport=gemini.transport(),
        sleep=_no_sleep,
        downloader=FakeDownloader(),
        youtube_downloader=youtube,
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    response = client.post("/clip-review", json={"url": url, "game_hint": "Warzone", "start_seconds": 600})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "ocr"
    assert body["source"]["duration_seconds"] == 900.0
    assert body["source"]["clip_start_seconds"] == 600
    assert body["source"]["clip_end_seconds"] == 720.0
    assert youtube.calls[0]["max_seconds"] == 120
    assert youtube.calls[0]["start_seconds"] == 600
    # The download is already trimmed, so OCR starts at 0 of that file but reports original video times.
    assert fake.calls[0]["options"].start_seconds is None
    assert fake.calls[0]["options"].time_offset_seconds == 600.0
    assert gemini.requests == []

    # 0:00 is a real start time for a long video: read the first two minutes.
    first = client.post("/clip-review", json={"url": url, "game_hint": "Warzone", "start_seconds": 0})
    assert first.status_code == 200, first.text
    assert first.json()["source"]["clip_start_seconds"] == 0
    assert first.json()["source"]["clip_end_seconds"] == 120.0
    assert youtube.calls[-1]["start_seconds"] == 0

    # A start near the end stops the read window at the end of the video.
    tail = client.post("/clip-review", json={"url": url, "game_hint": "Warzone", "start_seconds": 870})
    assert tail.status_code == 200, tail.text
    assert tail.json()["source"]["clip_start_seconds"] == 870
    assert tail.json()["source"]["clip_end_seconds"] == 900.0

    # Negative start times are rejected by request validation.
    bad = client.post("/clip-review", json={"url": url, "game_hint": "Warzone", "start_seconds": -5})
    assert bad.status_code == 422


def test_twitch_live_channel_tracks_one_game_with_start_and_stop(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=120.0)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    downloader = FakeDownloader(
        filename="source.mp4",
        payload=b"live-vod-part",
        title="Huskerrs live",
        duration=3600.0,
        video_id="2966031387",
    )
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=120.0),
        transport=gemini.transport(),
        sleep=_no_sleep,
        downloader=downloader,
        youtube_downloader=FakeDownloader(),
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    response = client.post(
        "/clip-review",
        json={
            "url": "https://www.twitch.tv/huskerrs",
            "game_hint": "Warzone",
            "start_seconds": 600,
            "end_seconds": 720,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    source = body["source"]
    assert body["engine"] == "ocr"
    assert source["kind"] == "twitch_live"
    assert source["url"] == "https://www.twitch.tv/huskerrs"
    assert source["channel"] == "huskerrs"
    assert source["video_id"] == "2966031387"  # the live stream's current VOD
    assert source["duration_seconds"] == 3600.0  # full stream length so far
    assert source["clip_start_seconds"] == 600
    assert source["clip_end_seconds"] == 720
    assert source["selected_start_seconds"] == 600
    assert source["selected_end_seconds"] == 720
    assert source["partial_segment"] is False
    call = downloader.calls[0]
    assert call["url"] == "https://www.twitch.tv/huskerrs"
    assert call["live_channel"] is True
    assert call["start_seconds"] == 600
    assert call["end_seconds"] == 720
    assert fake.calls[0]["options"].time_offset_seconds == 600.0
    assert fake.calls[0]["options"].read_seconds == 120.0
    assert fake.calls[0]["options"].partial_segment is False
    assert gemini.requests == []

    # No start or stop for a live channel: ask for them before downloading.
    before = len(downloader.calls)
    missing = client.post("/clip-review", json={"url": "https://www.twitch.tv/huskerrs", "game_hint": "Warzone"})
    assert missing.status_code == 422
    assert error_body(missing)["error"] == "TWITCH_TIME_REQUIRED"
    assert len(downloader.calls) == before


def test_twitch_live_channel_reads_end_of_long_game_part(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=120.0)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    downloader = FakeDownloader(duration=3600.0, video_id="2966031387")
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=120.0),
        transport=FakeGemini().transport(),
        sleep=_no_sleep,
        downloader=downloader,
        youtube_downloader=FakeDownloader(),
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    response = client.post(
        "/clip-review",
        json={
            "url": "https://www.twitch.tv/huskerrs",
            "game_hint": "Warzone",
            "start_seconds": 600,
            "end_seconds": 2400,
        },
    )
    assert response.status_code == 200, response.text
    source = response.json()["source"]
    assert source["selected_start_seconds"] == 600
    assert source["selected_end_seconds"] == 2400
    assert source["clip_start_seconds"] == 2280  # last 2:00 before the stop time
    assert source["clip_end_seconds"] == 2400
    assert source["partial_segment"] is True
    assert downloader.calls[0]["start_seconds"] == 600
    assert downloader.calls[0]["end_seconds"] == 2400
    assert fake.calls[0]["options"].time_offset_seconds == 2280.0
    assert fake.calls[0]["options"].read_seconds == 120.0
    assert fake.calls[0]["options"].partial_segment is True


def test_stop_time_caps_ocr_read_when_section_overshoots(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=14.98, frames=16)  # yt-dlp gave a 14.98s file for 0-8s
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    downloader = FakeDownloader(filename="source.mp4", payload=b"vod", title="Long VOD", duration=821.0)
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=120.0),
        transport=FakeGemini().transport(),
        sleep=_no_sleep,
        downloader=downloader,
        youtube_downloader=FakeDownloader(),
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    payload = {
        "url": "https://www.twitch.tv/videos/1302227402",
        "game_hint": "Warzone",
        "start_seconds": 0,
        "end_seconds": 8,
    }
    response = client.post("/clip-review", json=payload)
    assert response.status_code == 200, response.text
    source = response.json()["source"]
    assert (source["clip_start_seconds"], source["clip_end_seconds"]) == (0.0, 8.0)
    assert source["partial_segment"] is False
    # OCR is told to stop at the planned end (8s), not read the whole overshot 14.98s file.
    assert fake.calls[0]["options"].read_seconds == 8.0
    assert fake.calls[0]["options"].time_offset_seconds == 0.0

    # If the file ends early, the result reports the real read end instead of the planned stop.
    short = FakeOcr(_warzone_raw(), duration=5.0, frames=10)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", short)
    early = client.post("/clip-review", json=payload)
    assert early.status_code == 200, early.text
    assert early.json()["source"]["clip_end_seconds"] == 5.0
    assert short.calls[0]["options"].read_seconds == 8.0


def test_start_time_without_known_full_duration_keeps_duration_unknown(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=65.0)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    youtube = FakeDownloader(filename="source.mp4", payload=b"yt-part", title="Long VOD", duration=None)
    reviewer = cr.ClipReviewer(
        make_settings(api_key=None, ocr_enabled=True, ocr_max_seconds=120.0),
        transport=gemini.transport(),
        sleep=_no_sleep,
        downloader=FakeDownloader(),
        youtube_downloader=youtube,
    )
    client = TestClient(cr.create_clip_app(lambda: reviewer))
    response = client.post(
        "/clip-review",
        json={
            "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "game_hint": "Warzone",
            "start_seconds": 600,
        },
    )
    assert response.status_code == 200, response.text
    source = response.json()["source"]
    # Metadata failed, so the trimmed download's 65s is only the read window, not the full video length.
    assert source["clip_start_seconds"] == 600
    assert source["clip_end_seconds"] == 665.0
    assert source["duration_seconds"] is None


def test_plan_ocr_window_tail_and_validation() -> None:
    plan = cr.clip_ocr._plan_ocr_window
    assert plan(600.0, max_seconds=120.0, start_seconds=None, end_seconds=None) is None
    tail = plan(600.0, max_seconds=120.0, start_seconds=60.0, end_seconds=300.0)
    assert tail is not None
    assert (tail.read_start, tail.read_end) == (180.0, 300.0)
    assert (tail.selected_start, tail.selected_end) == (60.0, 300.0)
    assert (tail.seek_start, tail.read_seconds, tail.clock_start) == (180.0, 120.0, 180.0)
    assert tail.partial_segment is True

    short = plan(600.0, max_seconds=120.0, start_seconds=60.0, end_seconds=120.0)
    assert short is not None
    assert (short.read_start, short.read_end, short.read_seconds) == (60.0, 120.0, 60.0)
    assert short.partial_segment is False

    stop_only = plan(600.0, max_seconds=120.0, start_seconds=None, end_seconds=300.0)
    assert stop_only is not None
    assert (stop_only.selected_start, stop_only.read_start, stop_only.read_end) == (0.0, 180.0, 300.0)
    assert stop_only.partial_segment is True

    start_only = plan(600.0, max_seconds=120.0, start_seconds=60.0, end_seconds=None)
    assert start_only is not None
    assert (start_only.selected_start, start_only.selected_end) == (60.0, 180.0)
    assert start_only.partial_segment is False

    whole_short = plan(60.0, max_seconds=120.0, start_seconds=0.0, end_seconds=60.0)
    assert whole_short is not None
    assert (whole_short.read_start, whole_short.read_end) == (0.0, 60.0)
    assert whole_short.partial_segment is False

    cases = [
        (600.0, 300.0, 120.0, "INVALID_TIME_RANGE"),
        (600.0, 120.0, 0.0, "INVALID_TIME_RANGE"),
        (600.0, 600.0, None, "CLIP_START_OUT_OF_RANGE"),
        (600.0, 60.0, 601.0, "CLIP_END_OUT_OF_RANGE"),
    ]
    for duration, start, end, code in cases:
        with pytest.raises(cr.clip_ocr.OcrError) as info:
            plan(duration, max_seconds=120.0, start_seconds=start, end_seconds=end)
        assert info.value.code == code


def test_upload_with_local_reader_returns_ocr_result(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(tracked_player="Amara"), duration=41.5, frames=80)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    client = make_client(gemini, api_key=None, ocr_enabled=True)
    payload = b"\x00\x00\x00\x18ftypmp42fake-video"
    response = client.post(
        "/clip-review/upload",
        content=payload,
        headers={
            "Content-Type": "video/mp4",
            "X-Clip-Filename": "warzone%20clip.mp4",
            "X-Clip-Game-Hint": "Warzone",
            "X-Clip-Player-Hint": "Amara",
            "X-Clip-Engine": "ocr",
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "ocr"
    assert body["model"] == "local-ocr:easyocr"
    assert body["source"]["kind"] == "upload"
    assert body["source"]["title"] == "warzone clip.mp4"
    assert body["source"]["duration_seconds"] == 41.5
    assert body["source"]["size_mb"] == round(len(payload) / (1024 * 1024), 2)
    assert body["primary"] == {"label": "Kills", "value": "19"}
    assert fake.calls[0]["exists"] is True
    assert gemini.requests == []
    # engine=auto + supported game + no key also picks the local reader.
    auto = client.post(
        "/clip-review/upload",
        content=payload,
        headers={"Content-Type": "video/mp4", "X-Clip-Filename": "warzone.mp4", "X-Clip-Game-Hint": "Warzone"},
    )
    assert auto.status_code == 200, auto.text
    assert auto.json()["engine"] == "ocr"


def test_upload_with_start_time_seeks_and_reports_read_window(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=300.0, frames=200)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    client = make_client(gemini, api_key=None, ocr_enabled=True, ocr_max_seconds=120.0)
    payload = b"\x00\x00\x00\x18ftypmp42long-video"
    headers = {
        "Content-Type": "video/mp4",
        "X-Clip-Filename": "long%20warzone.mp4",
        "X-Clip-Game-Hint": "Warzone",
        "X-Clip-Start-Seconds": "45",
    }
    response = client.post("/clip-review/upload", content=payload, headers=headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["engine"] == "ocr"
    assert body["source"]["duration_seconds"] == 300.0
    assert body["source"]["clip_start_seconds"] == 45
    assert body["source"]["clip_end_seconds"] == 165.0
    options = fake.calls[0]["options"]
    assert options.start_seconds == 45.0  # start of the selected part in the uploaded file
    assert options.end_seconds is None
    assert options.time_offset_seconds == 0.0  # the OCR reader computes its own seek/clock offset
    assert options.read_seconds is None
    assert gemini.requests == []

    # Start 0:00 on a long upload reads the first two minutes instead of failing as too long.
    zero = {**headers, "X-Clip-Start-Seconds": "0"}
    zero_response = client.post("/clip-review/upload", content=payload, headers=zero)
    assert zero_response.status_code == 200, zero_response.text
    assert zero_response.json()["source"]["clip_start_seconds"] == 0
    assert zero_response.json()["source"]["clip_end_seconds"] == 120.0
    assert fake.calls[-1]["options"].start_seconds == 0.0

    # Bad start headers are rejected before the local reader starts.
    before = len(fake.calls)
    for bad_start in ("abc", "-5", "90000", "1.5"):
        bad_headers = {**headers, "X-Clip-Start-Seconds": bad_start}
        bad_response = client.post("/clip-review/upload", content=payload, headers=bad_headers)
        assert bad_response.status_code == 422
        assert error_body(bad_response)["error"] == "INVALID_START_TIME"
    assert len(fake.calls) == before


def test_upload_with_stop_time_reads_last_part_of_long_game(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr(_warzone_raw(), duration=600.0, frames=200)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    client = make_client(gemini, api_key=None, ocr_enabled=True, ocr_max_seconds=120.0)
    payload = b"\x00\x00\x00\x18ftypmp42long-game"
    base_headers = {
        "Content-Type": "video/mp4",
        "X-Clip-Filename": "ranked%20game.mp4",
        "X-Clip-Game-Hint": "Warzone",
        "X-Clip-Start-Seconds": "60",
        "X-Clip-End-Seconds": "300",
    }
    response = client.post("/clip-review/upload", content=payload, headers=base_headers)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["source"]["duration_seconds"] == 600.0
    assert body["source"]["clip_start_seconds"] == 180.0  # last 2:00 before the stop
    assert body["source"]["clip_end_seconds"] == 300.0
    assert body["source"]["selected_start_seconds"] == 60.0
    assert body["source"]["selected_end_seconds"] == 300.0
    assert body["source"]["partial_segment"] is True
    options = fake.calls[-1]["options"]
    assert (options.start_seconds, options.end_seconds) == (60.0, 300.0)
    assert options.partial_segment is False  # the OCR reader computes tail mode itself

    # A selected part that fits in the local limit is read whole.
    short_headers = {**base_headers, "X-Clip-End-Seconds": "120"}
    short = client.post("/clip-review/upload", content=payload, headers=short_headers)
    assert short.status_code == 200, short.text
    source = short.json()["source"]
    assert (source["clip_start_seconds"], source["clip_end_seconds"]) == (60.0, 120.0)
    assert (source["selected_start_seconds"], source["selected_end_seconds"]) == (60.0, 120.0)
    assert source["partial_segment"] is False

    # Invalid stop headers and a stop before the start are rejected before OCR starts.
    before = len(fake.calls)
    for bad_end in ("abc", "-5", "90000", "1.5"):
        bad_response = client.post(
            "/clip-review/upload", content=payload, headers={**base_headers, "X-Clip-End-Seconds": bad_end}
        )
        assert bad_response.status_code == 422
        assert error_body(bad_response)["error"] == "INVALID_END_TIME"
    same = client.post("/clip-review/upload", content=payload, headers={**base_headers, "X-Clip-End-Seconds": "60"})
    assert same.status_code == 422
    assert error_body(same)["error"] == "INVALID_TIME_RANGE"
    earlier = client.post("/clip-review/upload", content=payload, headers={**base_headers, "X-Clip-End-Seconds": "30"})
    assert earlier.status_code == 422
    assert error_body(earlier)["error"] == "INVALID_TIME_RANGE"
    zero = client.post("/clip-review/upload", content=payload, headers={**base_headers, "X-Clip-Start-Seconds": "", "X-Clip-End-Seconds": "0"})
    assert zero.status_code == 422
    assert error_body(zero)["error"] == "INVALID_TIME_RANGE"
    assert len(fake.calls) == before
    assert gemini.requests == []


@pytest.mark.parametrize(
    ("headers", "status", "code"),
    [
        ({"Content-Type": "video/mp4", "X-Clip-Engine": "magic"}, 422, "INVALID_ENGINE"),
        ({"Content-Type": "video/mp4", "X-Clip-Engine": "ocr"}, 422, "OCR_GAME_REQUIRED"),
        (
            {"Content-Type": "video/mp4", "X-Clip-Engine": "ocr", "X-Clip-Game-Hint": "PGA%20Tour%202K"},
            422,
            "OCR_GAME_NOT_SUPPORTED",
        ),
    ],
)
def test_upload_rejects_bad_reader_or_missing_game_before_reading(
    monkeypatch: pytest.MonkeyPatch, headers: dict[str, str], status: int, code: str
) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr()
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    client = make_client(FakeGemini(), api_key=None, ocr_enabled=True)
    response = client.post("/clip-review/upload", content=b"video-bytes", headers=headers)
    assert response.status_code == status
    assert error_body(response)["error"] == code
    assert fake.calls == []


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        (cr.clip_ocr.OcrError(429, "OCR_BUSY", "busy"), 429, "OCR_BUSY"),
        (cr.clip_ocr.OcrError(422, "CLIP_TOO_LONG", "too long"), 422, "CLIP_TOO_LONG"),
        (cr.clip_ocr.OcrError(503, "OCR_UNAVAILABLE", "no engine"), 503, "OCR_UNAVAILABLE"),
        (RuntimeError("boom"), 502, "OCR_FAILED"),
    ],
)
def test_local_reader_errors_are_mapped(monkeypatch: pytest.MonkeyPatch, error: Exception, status: int, code: str) -> None:
    _ocr_ready(monkeypatch, True)
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", FakeOcr(error=error))
    client = make_client(FakeGemini(), api_key=None, ocr_enabled=True)
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "Warzone"})
    assert response.status_code == status
    assert error_body(response)["error"] == code


def test_local_reader_busy_is_reported_before_download(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr()
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini()
    downloader = FakeDownloader()
    client = make_client(gemini, downloader=downloader, api_key=None, ocr_enabled=True)
    cr.clip_ocr.acquire_ocr_slot()  # another clip is being read right now
    try:
        response = client.post(
            "/clip-review",
            json={"url": "https://clips.twitch.tv/MuddyRenownedDugongPraiseIt-9iQ7uILijff_C-PK", "game_hint": "Warzone"},
        )
    finally:
        cr.clip_ocr.release_ocr_slot()
    assert response.status_code == 429
    assert error_body(response)["error"] == "OCR_BUSY"
    assert downloader.calls == []  # no download while the reader is busy
    assert fake.calls == []


def test_ocr_engine_requires_installed_reader_and_auto_falls_back(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, False)
    client = make_client(FakeGemini(), api_key=None, ocr_enabled=True)
    response = client.post(
        "/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "Warzone", "engine": "ocr"}
    )
    assert response.status_code == 503
    detail = error_body(response)
    assert detail["error"] == "OCR_NOT_INSTALLED"
    assert "pip install -r ai-referee/requirements.txt" in detail["message"]

    # With a Gemini key, auto still falls back to Gemini for the same request.
    gemini = FakeGemini()
    fallback = make_client(gemini, ocr_enabled=True)
    ok = fallback.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "Warzone"})
    assert ok.status_code == 200, ok.text
    assert ok.json()["engine"] == "gemini"


def test_invalid_engine_is_rejected() -> None:
    gemini = FakeGemini()
    client = make_client(gemini)
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "engine": "magic"})
    assert response.status_code == 422
    assert error_body(response)["error"] == "INVALID_ENGINE"
    assert gemini.requests == []


def test_auto_unsupported_game_falls_back_to_gemini_when_key_exists(monkeypatch: pytest.MonkeyPatch) -> None:
    _ocr_ready(monkeypatch, True)
    fake = FakeOcr()
    monkeypatch.setattr(cr.clip_ocr, "read_clip_with_local_ocr", fake)
    gemini = FakeGemini(baseball_json())
    client = make_client(gemini, ocr_enabled=True)
    response = client.post("/clip-review", json={"url": "https://youtu.be/dQw4w9WgXcQ", "game_hint": "PGA Tour 2K"})
    assert response.status_code == 200, response.text
    assert response.json()["engine"] == "gemini"
    assert fake.calls == []


class _StubCounter:
    def __init__(self, label: str, current: Any) -> None:
        self.label = label
        self.current = current


class _StubBanner:
    def __init__(self, label: str, metric: str) -> None:
        self.label = label
        self.metric = metric
        self.config: dict[str, Any] = {}


class _StubScoreboard:
    label = "After-Action Report"


class _StubReading:
    def __init__(self, metrics: dict[str, Any], *, is_final: bool = True) -> None:
        self.metrics = metrics
        self.is_final = is_final


def test_build_review_warzone_with_counters_banners_placement_and_scoreboard() -> None:
    warzone = cr.clip_ocr.load_games_config()["games"]["warzone"]
    end_signal = {"reason": "final_placement", "result": "victory", "final_placement": 3}
    raw = cr.clip_ocr._build_review(
        "warzone",
        warzone,
        counters={"kills": _StubCounter("Kills", 19)},
        banners={"contract_complete": _StubBanner("Contract Complete", "contracts_completed")},
        event_counts={"contracts_completed": 2},
        counter_events={"kills": [{"time": 3.0, "value": 14}, {"time": 37.5, "value": 19}]},
        banner_events=[
            {"time": 12.0, "label": "Contract Complete", "metric": "contracts_completed", "count": 1, "contract_type": "Bounty", "confidence": 0.95},
            {"time": 44.0, "label": "Contract Complete", "metric": "contracts_completed", "count": 2, "contract_type": "Recon", "confidence": 0.93},
        ],
        scoreboard=_StubScoreboard(),
        scoreboard_events=[
            {"time": 61.0, "metrics": {"kills": 19, "deaths": 4, "damage": 3120}, "name": "Amara", "is_final": True, "confidence": 0.94}
        ],
        scoreboard_reading=_StubReading({"kills": 19, "deaths": 4, "damage": 3120}),
        end_signal=end_signal,
        end_events=[{"time": 62.0, "signal": end_signal}],
        player_name="Amara",
        frames_read=120,
    )
    assert raw["game"] == "Call of Duty: Warzone"
    assert raw["category"] == "shooter"
    assert raw["detail"] == "battle royale"
    assert raw["primary"] == {"label": "Kills", "value": "19"}
    assert raw["stats"] == [
        {"label": "Kills", "value": "19"},
        {"label": "Placement", "value": "#3"},
        {"label": "Contracts", "value": "2"},
        {"label": "Deaths", "value": "4"},
        {"label": "Damage", "value": "3120"},
    ]
    assert raw["answer"] == "You had 19 kills, finished #3 and completed 2 contracts in this clip."
    assert raw["confidence"] == 0.85
    assert raw["caveats"] == ""
    notes = [item["note"] for item in raw["evidence"]]
    assert len(notes) <= 5
    assert "Contract Complete banner seen (Bounty) — 1 counted" in notes
    assert any(note.startswith("Final After-Action Report (Amara): KILLS 19") for note in notes)
    assert "Final placement card: #3" in notes
    assert "HUD kills counter: 19" in notes
    # Normalization keeps the local reader's engine and model labels.
    normalized = cr.normalize_review(raw, {"reviewed_in_ms": 5, "model": "local-ocr:easyocr", "source": {"kind": "upload"}, "engine": "ocr"})
    assert normalized["engine"] == "ocr"
    assert normalized["model"] == "local-ocr:easyocr"
    assert normalized["primary"] == {"label": "Kills", "value": "19"}


def test_build_review_warzone_without_end_screen_or_player_reports_what_is_missing() -> None:
    warzone = cr.clip_ocr.load_games_config()["games"]["warzone"]
    raw = cr.clip_ocr._build_review(
        "warzone",
        warzone,
        counters={"kills": _StubCounter("Kills", 19)},
        banners={"contract_complete": _StubBanner("Contract Complete", "contracts_completed")},
        event_counts={},
        counter_events={"kills": [{"time": 38.0, "value": 19}]},
        banner_events=[],
        scoreboard=_StubScoreboard(),
        scoreboard_events=[],
        scoreboard_reading=None,
        end_signal=None,
        end_events=[],
        player_name=None,
        frames_read=78,
    )
    assert raw["primary"] == {"label": "Kills", "value": "19"}
    assert {item["label"]: item["value"] for item in raw["stats"]} == {
        "Kills": "19",
        "Placement": "Not shown",
        "Contracts": "0",
        "Deaths": "Not shown",
        "Damage": "Not shown",
    }
    assert raw["confidence"] == 0.85
    assert "Placement comes from the end-of-match screen and was not found in this clip." in raw["caveats"]
    assert "Add the player name so the local reader can find their row on the final scoreboard." in raw["caveats"]
    assert raw["answer"] == "You had 19 kills and completed 0 contracts in this clip."

    empty = cr.clip_ocr._build_review(
        "warzone",
        warzone,
        counters={"kills": _StubCounter("Kills", None)},
        banners={"contract_complete": _StubBanner("Contract Complete", "contracts_completed")},
        event_counts={},
        counter_events={},
        banner_events=[],
        scoreboard=_StubScoreboard(),
        scoreboard_events=[],
        scoreboard_reading=None,
        end_signal={"reason": "final_scoreboard", "result": "victory"},
        end_events=[],
        player_name="Amara",
        frames_read=10,
    )
    assert empty["primary"] == {"label": "Kills", "value": "Not shown"}
    assert empty["confidence"] == 0.2
    assert "The kills number was not readable in this clip." in empty["caveats"]
    assert "The scoreboard row for this player was not readable in this clip." in empty["caveats"]


def test_build_review_warzone_partial_tail_does_not_claim_zero_contracts() -> None:
    warzone = cr.clip_ocr.load_games_config()["games"]["warzone"]
    raw = cr.clip_ocr._build_review(
        "warzone",
        warzone,
        counters={"kills": _StubCounter("Kills", 19)},
        banners={"contract_complete": _StubBanner("Contract Complete", "contracts_completed")},
        event_counts={},
        counter_events={"kills": [{"time": 140.0, "value": 19}]},
        banner_events=[],
        scoreboard=_StubScoreboard(),
        scoreboard_events=[],
        scoreboard_reading=None,
        end_signal=None,
        end_events=[],
        player_name=None,
        frames_read=78,
        partial_segment=True,
    )
    stats = {item["label"]: item["value"] for item in raw["stats"]}
    assert stats["Kills"] == "19"
    assert stats["Contracts"] == "Not shown"  # earlier banners were not read, so do not claim 0
    assert "Only the end of the selected game part was read" in raw["caveats"]
    assert "contract banners" in raw["caveats"]
    assert raw["answer"] == "You had 19 kills in this clip."


class _StubTeamScore:
    def __init__(self, left_name: str, left_score: int, right_name: str, right_score: int) -> None:
        self.left_name = left_name
        self.left_score = left_score
        self.right_name = right_name
        self.right_score = right_score


def _empty_review(template_key: str, **kwargs: Any) -> dict[str, Any]:
    game_cfg = cr.clip_ocr.load_games_config()["games"][template_key]
    params: dict[str, Any] = {
        "counters": {},
        "banners": {},
        "event_counts": {},
        "counter_events": {},
        "banner_events": [],
        "scoreboard": _StubScoreboard(),
        "scoreboard_events": [],
        "scoreboard_reading": None,
        "end_signal": None,
        "end_events": [],
        "player_name": None,
        "frames_read": 40,
    }
    params.update(kwargs)
    return cr.clip_ocr._build_review(template_key, game_cfg, **params)


def test_build_review_sports_reports_score_and_winner() -> None:
    reading = _StubTeamScore("LAL", 102, "BOS", 98)
    raw = _empty_review(
        "nba_2k",
        team_score_reading=reading,
        team_score_events=[
            {"time": 58.0, "left": "LAL", "left_score": 102, "right_score": 98, "right": "BOS", "confidence": 0.95}
        ],
    )
    assert raw["game"] == "NBA 2K"
    assert raw["category"] == "sports"
    assert raw["primary"] == {"label": "Score", "value": "102 – 98"}
    stats = {item["label"]: item["value"] for item in raw["stats"]}
    assert stats["LAL"] == "102"
    assert stats["BOS"] == "98"
    assert stats["Winner"] == "LAL"
    assert raw["answer"] == "LAL 102, BOS 98. LAL wins."
    assert raw["confidence"] == 0.85
    assert any(item["note"] == "Scoreboard: LAL 102 – 98 BOS" for item in raw["evidence"])
    assert "latest clear scoreboard" in raw["caveats"]

    tie = _empty_review("nhl", team_score_reading=_StubTeamScore("BOS", 3, "TOR", 3))
    assert {item["label"]: item["value"] for item in tie["stats"]}["Winner"] == "Tie"
    assert tie["answer"] == "BOS 3, TOR 3. The game is tied."

    none = _empty_review("mlb_the_show")
    assert none["primary"] == {"label": "Score", "value": "Not shown"}
    assert none["confidence"] == 0.2
    assert none["answer"] == "The game score was not readable in this clip."
    assert "The game score was not readable in this clip." in none["caveats"]


def test_build_review_racing_reports_place() -> None:
    live = _empty_review(
        "mario_kart",
        counters={"placement": _StubCounter("Position", 2)},
        counter_events={"placement": [{"time": 30.0, "value": 2}]},
    )
    assert live["primary"] == {"label": "Place", "value": "2nd"}
    assert live["answer"] == "You were in 2nd place at the end of this clip."
    assert "live position counter" in live["caveats"]
    assert live["confidence"] == 0.8

    signal = {"reason": "final_placement", "result": "victory", "final_placement": 1}
    final = _empty_review(
        "mario_kart",
        counters={"placement": _StubCounter("Position", 2)},
        end_signal=signal,
        end_events=[{"time": 58.0, "signal": signal}],
    )
    assert final["primary"] == {"label": "Place", "value": "1st"}
    assert final["answer"] == "You finished 1st in this clip."
    assert final["confidence"] == 0.85
    assert {item["label"]: item["value"] for item in final["stats"]}["Result"] == "Win"

    # Rocket League has no position HUD: WIN maps to 1st, LOSS to 2nd.
    won = _empty_review("rocket_league", end_signal={"reason": "banner", "result": "victory"})
    assert won["primary"] == {"label": "Place", "value": "1st"}
    assert {item["label"]: item["value"] for item in won["stats"]} == {"Place": "1st", "Result": "Win"}
    lost = _empty_review("rocket_league", end_signal={"reason": "banner", "result": "defeat"})
    assert lost["primary"] == {"label": "Place", "value": "2nd"}
    assert lost["answer"] == "You finished 2nd in this clip (loss)."
    none = _empty_review("rocket_league")
    assert none["primary"] == {"label": "Place", "value": "Not shown"}
    assert none["confidence"] == 0.2


def test_build_review_fighting_reports_round_score_and_winner() -> None:
    raw = _empty_review(
        "tekken",
        counters={
            "round_score": _StubCounter("Your rounds won", 2),
            "opponent_round_score": _StubCounter("Opponent rounds won", 1),
        },
    )
    assert raw["primary"] == {"label": "Rounds won", "value": "2"}
    assert raw["answer"] == "You won the match 2–1 in this clip."
    assert {item["label"]: item["value"] for item in raw["stats"]} == {
        "Rounds won": "2",
        "Opponent rounds": "1",
        "Winner": "You",
    }
    lost = _empty_review("street_fighter", end_signal={"reason": "banner", "result": "defeat"})
    assert lost["primary"] == {"label": "Rounds won", "value": "Not shown"}
    assert {item["label"]: item["value"] for item in lost["stats"]}["Winner"] == "Opponent"
    assert lost["answer"] == "You lost the match in this clip."
    assert lost["confidence"] == 0.75


def test_build_review_valorant_uses_scoreboard_kda() -> None:
    raw = _empty_review(
        "valorant",
        scoreboard_events=[
            {"time": 50.0, "metrics": {"kills": 21, "assists": 6, "deaths": 15}, "name": "Amara", "is_final": False, "confidence": 0.93}
        ],
        scoreboard_reading=_StubReading({"kills": 21, "assists": 6, "deaths": 15}, is_final=False),
        player_name="Amara",
    )
    assert raw["primary"] == {"label": "Kills", "value": "21"}
    assert raw["answer"] == "You had 21 kills, 6 assists and 15 deaths in this clip."
    assert raw["confidence"] == 0.85
    assert "Rounds won" not in {item["label"] for item in raw["stats"]}


def test_score_bug_reader_parses_team_score_and_repairs_digits() -> None:
    import numpy as np
    import ocr_readers as readers_mod

    class FakeEngine:
        def __init__(self, tokens: list[str]) -> None:
            self.tokens = tokens

        def ensure_ready(self) -> None:
            return None

        def read(self, _image: Any) -> list[Any]:
            return [
                readers_mod.OCRToken(text=text, confidence=0.96, x1=index * 20, y1=0, x2=index * 20 + 18, y2=20)
                for index, text in enumerate(self.tokens)
            ]

    config = cr.clip_ocr.load_games_config()["games"]["nba_2k"]["team_score"]
    frame = np.zeros((120, 400, 3), dtype=np.uint8)
    reader = readers_mod.ScoreBugReader(config, FakeEngine(["LAL", "1O2", "-", "98", "BOS"]), confidence_gate=0.9, stable_frames=2)
    first = reader.read(frame, 1.0)
    second = reader.read(frame, 1.5)
    assert first is None  # needs stable_frames equal reads
    assert second is not None
    assert (second.left_name, second.left_score, second.right_score, second.right_name) == ("LAL", 102, 98, "BOS")
    assert second.signature == ("LAL", 102, 98, "BOS")

    # No team names on the bug: the reader stays quiet instead of guessing a winner.
    nameless = readers_mod.ScoreBugReader(config, FakeEngine(["102", "-", "98"]), confidence_gate=0.9, stable_frames=1)
    assert nameless.read(frame, 1.0) is None
    # Disabled config does nothing.
    disabled = readers_mod.ScoreBugReader({**config, "enabled": False}, FakeEngine(["LAL", "102", "-", "98", "BOS"]))
    assert disabled.read(frame, 1.0) is None


def test_download_youtube_clip_merges_dash_formats_and_uses_access_options(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Short", "duration": 40.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"video")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    monkeypatch.setattr(cr.shutil, "which", lambda name: "/usr/bin/node" if name == "node" else None)
    cookies = tmp_path / "cookies.txt"
    cookies.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(cookies))
    monkeypatch.setenv("YTDLP_PROXY", "http://127.0.0.1:8888")
    clip = cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0)
    assert clip.path.name == "source.mp4"
    download_cmd = calls[-1]
    # YouTube now serves DASH video-only streams: the selector asks for video + audio and ffmpeg merges them.
    selector = download_cmd[download_cmd.index("-f") + 1]
    assert selector.startswith("bv*[ext=mp4][height<=720][vcodec^=avc1]+ba[ext=m4a]/")
    assert "bv*+ba/b" in selector
    assert download_cmd[download_cmd.index("--merge-output-format") + 1] == "mp4"
    assert "--download-sections" not in download_cmd
    # Node runs YouTube's JS challenge; the cookies file and proxy are passed to both yt-dlp calls.
    for cmd in calls:
        assert cmd[cmd.index("--js-runtimes") + 1] == "node"
        assert cmd[cmd.index("--cookies") + 1] == str(cookies)
        assert cmd[cmd.index("--proxy") + 1] == "http://127.0.0.1:8888"

    # A missing cookies file is skipped instead of passed to yt-dlp.
    monkeypatch.setenv("YTDLP_COOKIES_FILE", str(tmp_path / "missing.txt"))
    monkeypatch.delenv("YTDLP_PROXY")
    calls.clear()
    cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0)
    assert "--cookies" not in calls[-1]
    assert "--proxy" not in calls[-1]


def test_download_youtube_clip_start_time_cuts_one_section_and_checks_range(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Long video", "duration": 900.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"section")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)

    clip = cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=75
    )
    assert clip.path.name == "source.mp4"
    assert clip.duration_seconds == 900.0  # full video length, not the section length
    cmd = calls[-1]
    assert cmd[cmd.index("--download-sections") + 1] == "*0:01:15-0:03:15"
    assert "--force-keyframes-at-cuts" in cmd
    assert "--match-filter" not in cmd
    assert cmd[cmd.index("--merge-output-format") + 1] == "mp4"

    # 0:00 reads the first two minutes of a long video.
    cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=0
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0:00:00-0:02:00"

    # A start near the end stops at the end of the video.
    cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=850
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0:14:10-0:15:00"

    # Start at or past the end is rejected before any download.
    before = len(calls)
    with pytest.raises(cr.ClipError) as out_of_range:
        cr.download_youtube_clip(
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=900
        )
    assert out_of_range.value.code == "CLIP_START_OUT_OF_RANGE"
    assert "15:00" in out_of_range.value.message
    # Only the metadata probe ran; the range is rejected before the download call.
    assert len(calls) == before + 1
    assert "-J" in calls[-1]

    # A short video at 0:00 (or with no start) needs no section cut.
    def short_run(section_cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(section_cmd)
        if "-J" in section_cmd:
            return Run(0, json.dumps({"title": "Short", "duration": 40.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"short")
        return Run(0)

    monkeypatch.setattr(cr.subprocess, "run", short_run)
    cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=0
    )
    assert "--download-sections" not in calls[-1]

    # When the metadata probe fails, a start time still limits the download to one section.
    def no_meta_run(section_cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(section_cmd)
        if "-J" in section_cmd:
            return Run(1, stderr="ERROR: metadata unavailable")
        (tmp_path / "source.mp4").write_bytes(b"section")
        return Run(0)

    monkeypatch.setattr(cr.subprocess, "run", no_meta_run)
    cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0, start_seconds=10
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0:00:10-0:02:10"
    assert "--match-filter" not in calls[-1]


def test_download_youtube_clip_stop_time_reads_tail_of_long_part(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Long game", "duration": 900.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"section")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)

    # The whole game part is 13:10 long: only the last 2:00 before the stop time is downloaded.
    tail = cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=10,
        end_seconds=800,
    )
    cmd = calls[-1]
    assert cmd[cmd.index("--download-sections") + 1] == "*0:11:20-0:13:20"
    assert tail.duration_seconds == 900.0
    assert (tail.read_start_seconds, tail.read_end_seconds) == (680.0, 800.0)
    assert (tail.selected_start_seconds, tail.selected_end_seconds) == (10.0, 800.0)
    assert tail.partial_segment is True

    # A game part that fits in the local limit is downloaded whole (from start to stop).
    short = cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=75,
        end_seconds=120,
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0:01:15-0:02:00"
    assert (short.read_start_seconds, short.read_end_seconds) == (75.0, 120.0)
    assert (short.selected_start_seconds, short.selected_end_seconds) == (75.0, 120.0)
    assert short.partial_segment is False

    # Stop time without a start time: the part starts at 0:00.
    stop_only = cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        end_seconds=300,
    )
    assert calls[-1][calls[-1].index("--download-sections") + 1] == "*0:03:00-0:05:00"
    assert (stop_only.selected_start_seconds, stop_only.selected_end_seconds) == (0.0, 300.0)
    assert (stop_only.read_start_seconds, stop_only.read_end_seconds) == (180.0, 300.0)
    assert stop_only.partial_segment is True

    # Stop at or before start, and stop past the end, are rejected before any download.
    before = len(calls)
    for start, end, code in ((50, 50, "INVALID_TIME_RANGE"), (50, 40, "INVALID_TIME_RANGE"), (10, 901, "CLIP_END_OUT_OF_RANGE")):
        with pytest.raises(cr.ClipError) as info:
            cr.download_youtube_clip(
                "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                tmp_path,
                max_seconds=120,
                timeout=30.0,
                start_seconds=start,
                end_seconds=end,
            )
        assert info.value.code == code
    assert len(calls) == before + 3  # one metadata probe each, no download calls
    assert all("-J" in call for call in calls[-3:])
    assert "15:00" in info.value.message

    # A short video selected from 0:00 to its end needs no section cut.
    def short_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Short game", "duration": 40.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"short")
        return Run(0)

    monkeypatch.setattr(cr.subprocess, "run", short_run)
    whole = cr.download_youtube_clip(
        "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        tmp_path,
        max_seconds=120,
        timeout=30.0,
        start_seconds=0,
        end_seconds=40,
    )
    assert "--download-sections" not in calls[-1]
    assert (whole.read_start_seconds, whole.read_end_seconds) == (0.0, 40.0)
    assert whole.partial_segment is False


def test_download_youtube_clip_explains_when_youtube_blocks_the_server(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    def fake_run(cmd: list[str], **_kwargs: Any) -> Any:
        if "-J" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps({"title": "MLB", "duration": 60.0}), stderr="")
        return subprocess.CompletedProcess(
            cmd,
            1,
            stdout="",
            stderr="ERROR: [youtube] WUPmETtsHxs: Video unavailable. This content isn\u2019t available.",
        )

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    with pytest.raises(cr.ClipError) as blocked:
        cr.download_youtube_clip("https://www.youtube.com/watch?v=WUPmETtsHxs", tmp_path, max_seconds=120, timeout=30.0)
    assert blocked.value.code == "CLIP_DOWNLOAD_FAILED"
    assert "Upload file" in blocked.value.message
    assert "YTDLP_COOKIES_FILE" in blocked.value.message


def test_download_youtube_clip_uses_ytdlp_and_reports_failures(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[list[str]] = []

    class Run:
        def __init__(self, returncode: int, stdout: str = "", stderr: str = "") -> None:
            self.returncode = returncode
            self.stdout = stdout
            self.stderr = stderr

    def fake_run(cmd: list[str], **_kwargs: Any) -> Run:
        calls.append(cmd)
        if "-J" in cmd:
            return Run(0, json.dumps({"title": "Warzone Short", "duration": 39.0, "is_live": False}))
        (tmp_path / "source.mp4").write_bytes(b"yt-video-bytes")
        return Run(0)

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: ["yt-dlp"])
    monkeypatch.setattr(cr.subprocess, "run", fake_run)
    clip = cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0)
    assert clip.path.name == "source.mp4"
    assert clip.title == "Warzone Short"
    assert clip.duration_seconds == 39.0
    assert len(calls) == 2
    assert "--skip-download" in calls[0] and "-J" in calls[0]
    assert "-J" not in calls[1]

    # Live stream and long video are rejected before download.
    monkeypatch.setattr(cr.subprocess, "run", lambda *_a, **_k: Run(0, json.dumps({"is_live": True})))
    with pytest.raises(cr.ClipError) as live:
        cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0)
    assert live.value.code == "LIVE_CHANNEL_NOT_SUPPORTED"

    monkeypatch.setattr(cr.subprocess, "run", lambda *_a, **_k: Run(0, json.dumps({"duration": 900, "is_live": False})))
    with pytest.raises(cr.ClipError) as long_video:
        cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmp_path, max_seconds=120, timeout=30.0)
    assert long_video.value.code == "CLIP_TOO_LONG"
    assert "start time" in long_video.value.message.lower()

    # Download failure (metadata also fails) is reported as CLIP_DOWNLOAD_FAILED and the download
    # retry is length-filtered so a long video is not fetched in full.
    fresh = tmp_path / "fresh"
    fresh.mkdir()
    fail_calls: list[list[str]] = []

    def fail_run(cmd: list[str], **_kwargs: Any) -> Run:
        fail_calls.append(cmd)
        return Run(1, stderr="ERROR: Video unavailable")

    monkeypatch.setattr(cr.subprocess, "run", fail_run)
    with pytest.raises(cr.ClipError) as failed:
        cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", fresh, max_seconds=120, timeout=30.0)
    assert failed.value.status_code == 422
    assert failed.value.code == "CLIP_DOWNLOAD_FAILED"
    assert fail_calls[-1][fail_calls[-1].index("--match-filter") + 1] == "duration <= 120"

    # A good metadata probe already enforces the cap, so no download filter is added.
    assert "--match-filter" not in calls[1]

    monkeypatch.setattr(cr, "ytdlp_command", lambda _settings: None)
    with pytest.raises(cr.ClipError) as missing:
        cr.download_youtube_clip("https://www.youtube.com/watch?v=dQw4w9WgXcQ", fresh)
    assert missing.value.code == "CLIP_DOWNLOADER_MISSING"


def test_sampled_frames_use_clock_offset_for_trimmed_segment() -> None:
    class FakeFrame:
        shape = (2, 2, 3)

        def __init__(self, value: int) -> None:
            self.value = value

    class FakeCap:
        def __init__(self) -> None:
            self.index = 0

        def read(self) -> tuple[bool, Any]:
            if self.index >= 10:
                return False, None
            self.index += 1
            return True, FakeFrame(self.index)

        def grab(self) -> bool:
            if self.index >= 10:
                return False
            self.index += 1
            return True

    samples = list(cr.clip_ocr._iter_sampled_frames(FakeCap(), None, 2.0, 1.0, 3.0, clock_offset=600.0))
    assert [round(timestamp, 2) for timestamp, _frame in samples] == [600.0, 601.0, 602.0, 603.0]
    assert samples[0][1].value == 1
