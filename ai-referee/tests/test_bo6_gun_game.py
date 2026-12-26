"""Tests for the AI Stream Sandbox Real HUD reader (BO6 Gun Game, local OCR).

Pure timeline tests need no OpenCV/EasyOCR. The endpoint tests replace the downloader,
OCR engine and scanner, so they run without the heavy OCR stack:

    cd ai-referee && pytest tests/test_bo6_gun_game.py -q
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import bo6_gun_game as bo6  # noqa: E402
import clip_review as cr  # noqa: E402


# ---------------------------------------------------------------------------
# Live timeline (build_live_events)
# ---------------------------------------------------------------------------
def hs(t: float, own: int | None, conf: float = 0.95) -> bo6.HudSample:
    return bo6.HudSample(t=t, own=own, own_conf=conf, hud_present=True)


def steps(live: dict[str, Any]) -> list[tuple[float, int]]:
    return [(event["t"], event["kills"]) for event in live["events"]]


def test_timeline_confirms_steps_and_rejects_noise() -> None:
    samples = [
        hs(10, 0),
        hs(12, 1),
        hs(14, 1),
        hs(16, 9),  # jump above JUMP_LIMIT -> rejected
        hs(18, 2),
        hs(20, 2),
        hs(22, 1),  # decrease -> rejected
        hs(24, 3),
        hs(26, 4),  # unconfirmed last step without a final result -> rejected
    ]
    live = bo6.build_live_events(samples)
    assert steps(live) == [(12.0, 1), (18.0, 2), (24.0, 3)]
    assert live["level"] == 3
    assert live["rejected"] == 3


def test_first_reading_above_jump_limit_is_ignored() -> None:
    samples = [hs(10, 7), hs(20, 2), hs(22, 3), hs(24, 4), hs(26, 4)]
    live = bo6.build_live_events(samples)
    assert steps(live) == [(20.0, 1), (20.0, 2), (22.0, 3), (24.0, 4)]
    assert live["level"] == 4
    assert live["rejected"] == 1


def test_final_result_proves_an_unconfirmed_last_step() -> None:
    # VOD2-style tail: 13 -> 14 -> 15 (low confidence) -> garbage 5, end screen says 16.
    samples = [
        hs(100, 3),
        hs(102, 6),
        hs(104, 9),
        hs(106, 12),
        hs(108, 13),
        hs(110, 13),
        hs(222, 14),
        hs(224, 14),
        hs(226, 15, 0.75),
        hs(228, 5, 0.34),
    ]
    without_final = bo6.build_live_events(samples)
    assert without_final["level"] == 14
    assert steps(without_final)[-1] == (222.0, 14)

    with_final = bo6.build_live_events(samples, final_kills=16)
    assert with_final["level"] == 15
    assert steps(with_final)[-1] == (226.0, 15)

    # The proof only works for a value below the final: 15 == final does not confirm 15.
    same_as_final = bo6.build_live_events(samples, final_kills=15)
    assert same_as_final["level"] == 14


def test_unconfirmed_step_needs_minimum_confidence_for_final_proof() -> None:
    samples = [hs(100, 3), hs(102, 6), hs(104, 9), hs(106, 12), hs(108, 13), hs(222, 14), hs(224, 14), hs(226, 15, 0.4), hs(228, 5)]
    live = bo6.build_live_events(samples, final_kills=16)
    assert live["level"] == 14


def test_unreadable_spree_resyncs_only_when_two_readings_agree() -> None:
    # HUD unreadable through a 4-kill spree: 3 -> 7 -> 7 -> 8 -> 8 resyncs at 7.
    resynced = bo6.build_live_events([hs(10, 3), hs(12, 7), hs(14, 7), hs(16, 8), hs(18, 8)])
    assert steps(resynced) == [
        (10.0, 1),
        (10.0, 2),
        (10.0, 3),
        (12.0, 4),
        (12.0, 5),
        (12.0, 6),
        (12.0, 7),
        (16.0, 8),
    ]
    assert resynced["level"] == 8

    # A one-off high misread (no agreeing next reading) is still rejected.
    single = bo6.build_live_events([hs(10, 3), hs(12, 9), hs(14, 4), hs(16, 5), hs(18, 5)])
    assert single["level"] == 5
    assert (12.0, 9) not in steps(single)

    # The resync needs confidence on both agreeing readings.
    weak = bo6.build_live_events([hs(10, 3), hs(12, 7, 0.5), hs(14, 7, 0.95), hs(16, 4), hs(18, 5), hs(20, 5)])
    assert weak["level"] == 5


def test_hidden_hud_samples_are_skipped() -> None:
    samples = [
        hs(10, 1),
        bo6.HudSample(t=12, own=None, hud_present=False),
        hs(14, 1),
        hs(16, 2),
        hs(18, 2),
        bo6.HudSample(t=20, own=9, hud_present=False),
    ]
    live = bo6.build_live_events(samples)
    assert steps(live) == [(10.0, 1), (16.0, 2)]
    assert live["reads"] == 4  # samples without the HUD (or without a number) are not reads


# ---------------------------------------------------------------------------
# End-screen final result (choose_final)
# ---------------------------------------------------------------------------
def es(t: float, kind: str, value: int | None, conf: float, detail: str = "") -> bo6.EndSample:
    return bo6.EndSample(t=t, kind=kind, value=value, confidence=conf, detail=detail)


def test_choose_final_uses_first_hit_for_time_and_best_hit_for_confidence() -> None:
    samples = [
        es(232.0, "victory_screen", 16, 0.78, "rank=2"),
        es(234.0, "victory_row", None, 0.0, "row=2"),
        es(276.0, "scoreboard", 16, 1.0, "eliminations"),
    ]
    final = bo6.choose_final(samples, live_ceiling=15)
    assert final == {
        "kills": 16,
        "at": 232.0,
        "source": "victory_screen",
        "confidence": 1.0,
        "detail": "rank=2",
    }


def test_choose_final_single_hit_rules() -> None:
    strong = [es(226.0, "victory_screen", 11, 0.96, "rank=2")]
    final = bo6.choose_final(strong, live_ceiling=11)
    assert final is not None and final["kills"] == 11 and final["at"] == 226.0

    # A weak one-off hit needs a second equal hit.
    weak = [es(232.0, "victory_screen", 16, 0.78, "rank=2")]
    assert bo6.choose_final(weak, live_ceiling=15) is None

    # Three kills above the live HUD ceiling is too far for a single hit (JUMP_LIMIT = 3, step <= 2).
    too_far = [es(226.0, "victory_screen", 11, 0.99, "rank=2")]
    assert bo6.choose_final(too_far, live_ceiling=8) is None

    # Title-only hits carry no number.
    assert bo6.choose_final([es(224.0, "victory_title", None, 0.0)], live_ceiling=11) is None
    assert bo6.choose_final([], live_ceiling=11) is None


def test_choose_final_prefers_more_hits_then_confidence() -> None:
    samples = [
        es(230.0, "victory_screen", 15, 0.99, "rank=2"),
        es(232.0, "victory_screen", 16, 0.80, "rank=2"),
        es(276.0, "scoreboard", 16, 0.85, "eliminations"),
    ]
    final = bo6.choose_final(samples, live_ceiling=14)
    assert final is not None
    assert final["kills"] == 16
    assert final["confidence"] == 0.85


# ---------------------------------------------------------------------------
# POST /clip-review/sandbox-scan
# ---------------------------------------------------------------------------
class FakeDownloader:
    def __init__(self, *, title: str = "gungame bo6", duration: float | None = 287.9, error: Exception | None = None) -> None:
        self.title = title
        self.duration = duration
        self.error = error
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
        self.calls.append({"url": url, "dest_dir": dest_dir, "max_seconds": max_seconds, "timeout": timeout})
        if self.error is not None:
            raise self.error
        path = Path(dest_dir) / "source.mp4"
        path.write_bytes(b"fake-mp4")
        return cr.DownloadedClip(path=path, title=self.title, duration_seconds=self.duration, video_id=None)


def scan_payload(**overrides: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "tracked_player": "POV player",
        "duration_seconds": 287.9,
        "events": [
            {"t": 134.0, "kills": 1, "confidence": 0.98},
            {"t": 134.0, "kills": 2, "confidence": 0.98},
            {"t": 226.0, "kills": 11, "confidence": 0.957, "source": "victory_screen"},
        ],
        "final": {"kills": 11, "at": 226.0, "source": "victory_screen", "confidence": 0.957, "detail": "rank=2"},
        "live": {"kills": 11, "hud_samples": 42, "reads": 21, "rejected": 1},
        "hud_samples": [{"t": 134.0, "own": 2}],
        "end_screen_samples": [],
        "warnings": [],
        "elapsed_seconds": 52.9,
    }
    payload.update(overrides)
    return payload


def make_sandbox_client(
    monkeypatch: pytest.MonkeyPatch,
    *,
    downloader: FakeDownloader | None = None,
    scan: Any = None,
    ocr_ready: bool = True,
    **settings_overrides: Any,
) -> tuple[TestClient, FakeDownloader, Any]:
    monkeypatch.setattr(
        cr.clip_ocr,
        "ocr_status",
        lambda backend="easyocr": {"ready": ocr_ready, "backend": backend, "missing": [] if ocr_ready else ["easyocr"]},
    )
    engine = object()
    monkeypatch.setattr(cr.clip_ocr, "_get_engine", lambda options: engine)
    if scan is not None:
        monkeypatch.setattr(bo6, "scan_gun_game_video", scan)
    fake_downloader = downloader or FakeDownloader()
    values: dict[str, Any] = {
        "api_key": None,
        "max_twitch_seconds": 1200,
        "download_timeout_seconds": 30.0,
        "ocr_enabled": True,
    }
    values.update(settings_overrides)
    reviewer = cr.ClipReviewer(cr.ClipSettings(**values), downloader=fake_downloader)
    return TestClient(cr.create_clip_app(lambda: reviewer)), fake_downloader, engine


def error_body(response: Any) -> dict[str, Any]:
    data = response.json()
    assert isinstance(data.get("detail"), dict), data
    return data["detail"]


def test_sandbox_scan_reads_twitch_vod_with_local_reader(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: dict[str, Any] = {}

    def fake_scan(path: Any, *, engine: Any, **kwargs: Any) -> dict[str, Any]:
        seen["path"] = Path(path)
        seen["engine"] = engine
        return scan_payload()

    downloader = FakeDownloader(title="gungame bo6", duration=287.9)
    client, _, engine = make_sandbox_client(monkeypatch, downloader=downloader, scan=fake_scan)
    response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822?t=1m"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["video_id"] == "2966460822"
    assert body["url"] == "https://www.twitch.tv/videos/2966460822"
    assert body["title"] == "gungame bo6"
    assert body["duration_seconds"] == 287.9
    assert body["game"] == "Black Ops 6 Gun Game"
    assert body["tracked_player"] == "POV player"
    assert body["final_kills"] == 11
    assert body["live_kills"] == 11
    assert body["final"]["source"] == "victory_screen"
    assert [event["kills"] for event in body["events"]] == [1, 2, 11]
    assert body["warnings"] == []
    assert body["elapsed_seconds"] == 52.9
    # Bulky debug samples are left out of the sandbox response.
    assert "hud_samples" not in body
    assert "end_screen_samples" not in body
    # The scanner got the downloaded file and the cached local OCR engine.
    assert seen["path"].name == "source.mp4"
    assert seen["engine"] is engine
    assert downloader.calls[0]["url"] == "https://www.twitch.tv/videos/2966460822"
    assert downloader.calls[0]["max_seconds"] == 1200
    # The single local-reader slot is released after the scan.
    cr.clip_ocr.acquire_ocr_slot()
    cr.clip_ocr.release_ocr_slot()


def test_sandbox_scan_requires_twitch_vod_link(monkeypatch: pytest.MonkeyPatch) -> None:
    client, downloader, _ = make_sandbox_client(monkeypatch, scan=lambda *a, **k: scan_payload())
    for url in ("https://clips.twitch.tv/SomeClipSlug123", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"):
        response = client.post("/clip-review/sandbox-scan", json={"url": url})
        assert response.status_code == 422
        detail = error_body(response)
        assert detail["error"] == "SANDBOX_VOD_REQUIRED"
        assert "twitch.tv/videos" in detail["message"]
    assert downloader.calls == []


def test_sandbox_scan_requires_installed_local_reader(monkeypatch: pytest.MonkeyPatch) -> None:
    client, downloader, _ = make_sandbox_client(monkeypatch, scan=lambda *a, **k: scan_payload(), ocr_ready=False)
    response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822"})
    assert response.status_code == 503
    detail = error_body(response)
    assert detail["error"] == "OCR_NOT_INSTALLED"
    assert "pip install -r ai-referee/requirements.txt" in detail["message"]
    assert downloader.calls == []


def test_sandbox_scan_reports_busy_reader_before_download(monkeypatch: pytest.MonkeyPatch) -> None:
    client, downloader, _ = make_sandbox_client(monkeypatch, scan=lambda *a, **k: scan_payload())
    cr.clip_ocr.acquire_ocr_slot()
    try:
        response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822"})
    finally:
        cr.clip_ocr.release_ocr_slot()
    assert response.status_code == 429
    assert error_body(response)["error"] == "OCR_BUSY"
    assert downloader.calls == []


def test_sandbox_scan_maps_too_long_vod(monkeypatch: pytest.MonkeyPatch) -> None:
    error = cr.ClipError(422, "CLIP_TOO_LONG", "This Twitch video is 60:00 long.")
    client, _, _ = make_sandbox_client(monkeypatch, downloader=FakeDownloader(error=error), scan=lambda *a, **k: scan_payload())
    response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822"})
    assert response.status_code == 422
    detail = error_body(response)
    assert detail["error"] == "VOD_TOO_LONG"
    assert "20 minutes" in detail["message"]


def test_sandbox_scan_maps_scanner_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    def boom(*args: Any, **kwargs: Any) -> dict[str, Any]:
        raise RuntimeError("opencv exploded")

    client, _, _ = make_sandbox_client(monkeypatch, scan=boom)
    response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822"})
    assert response.status_code == 502
    assert error_body(response)["error"] == "SANDBOX_SCAN_FAILED"
    # The reader slot is released even after a failure.
    cr.clip_ocr.acquire_ocr_slot()
    cr.clip_ocr.release_ocr_slot()


def test_sandbox_scan_allows_a_scan_with_no_readable_hud(monkeypatch: pytest.MonkeyPatch) -> None:
    empty = scan_payload(events=[], final=None, live={"kills": 0, "hud_samples": 0, "reads": 0, "rejected": 0}, warnings=["No live Gun Game HUD counter was readable in this video."])
    client, _, _ = make_sandbox_client(monkeypatch, scan=lambda *a, **k: empty)
    response = client.post("/clip-review/sandbox-scan", json={"url": "https://www.twitch.tv/videos/2966460822"})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["events"] == []
    assert body["final"] is None
    assert body["final_kills"] is None
    assert body["live_kills"] == 0
    assert body["warnings"]
