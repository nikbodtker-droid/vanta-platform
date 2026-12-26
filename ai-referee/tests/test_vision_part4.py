"""Part 4 tests — AI Stream Sandbox (sandbox scope, VOD capture, frame/box
snapshots) and AI Game Mapper templates compiled dynamically by the CV worker."""

from __future__ import annotations

import sys
import time
from pathlib import Path

import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
TESTS_DIR = Path(__file__).resolve().parent
for _p in (str(SERVICE_DIR), str(TESTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from test_vision_worker import (  # noqa: E402
    FakeRepository,
    FakeVisionOcr,
    b64_frame,
    dark_frame,
    make_config,
    make_hub,
)
from stream_worker import StreamInfo, StreamlinkResolver  # noqa: E402
from vision_engine import BBox, OcrBlock, VisionPipeline  # noqa: E402
from vision_templates import (  # noqa: E402
    TemplateLoader,
    bundled_template_rows,
    compile_profile,
    is_vision_row,
)
from vision_worker import (  # noqa: E402
    CreateSessionRequest,
    MatchScope,
    SessionParams,
    StreamlinkCaptureThread,
    get_vision_hub,
    reset_vision_hub,
    router as vision_router,
)


def sandbox_params(game_id: str = "warzone", **overrides) -> SessionParams:
    base = dict(
        game_id=game_id,
        scope=MatchScope(sandbox_id="sbx_test_1"),
        player_slot="player1",
        gamertag="NovaClutch",
        twitch_login="novaclutch",
        team_size=1,
        auto_capture=False,
    )
    base.update(overrides)
    return SessionParams(**base)


# ---------------------------------------------------------------------------
# Sandbox scope + request validation
# ---------------------------------------------------------------------------
def test_sandbox_scope_validates_and_uses_ephemeral_scope_key():
    scope = MatchScope(sandbox_id="sbx_abc")
    assert scope.validate() is scope
    assert scope.is_sandbox is True and scope.is_tournament is False
    assert scope.columns() == {}
    assert scope.scope_key("player1") == "sandbox:sbx_abc:player1"
    assert scope.scope_key("player2") == "sandbox:sbx_abc:player2"
    assert scope.as_dict() == {
        "h2h_match_id": None, "tournament_match_id": None, "tournament_id": None, "sandbox_id": "sbx_abc",
    }
    with pytest.raises(ValueError):
        MatchScope(sandbox_id="sbx_abc", h2h_match_id="aaaaaaa1-0000-4000-8000-000000000001").validate()
    with pytest.raises(ValueError):
        MatchScope(sandbox_id="sbx_abc", tournament_id="t_x", tournament_match_id="m1").validate()
    with pytest.raises(ValueError):
        MatchScope().validate()
    # Existing scopes keep their exact public shape.
    h2h = MatchScope(h2h_match_id="aaaaaaa1-0000-4000-8000-000000000001")
    assert h2h.as_dict() == {"h2h_match_id": "aaaaaaa1-0000-4000-8000-000000000001", "tournament_match_id": None, "tournament_id": None}


def test_create_session_request_sandbox_and_vod_validation():
    req = CreateSessionRequest(
        game_id="warzone", player_slot="player1", gamertag="NovaClutch", twitch_login="@NovaClutch",
        sandbox=True, vod_url="https://www.twitch.tv/videos/2233445566",
    )
    assert req.sandbox is True and req.sandbox_id and req.sandbox_id.startswith("sbx_")
    params = req.to_params()
    assert params.scope.sandbox_id == req.sandbox_id and params.vod_url == "https://www.twitch.tv/videos/2233445566"
    assert params.session_kind == "vod" and params.twitch_login == "novaclutch"
    assert params.scope.validate().scope_key("player1") == f"sandbox:{req.sandbox_id}:player1"

    live = CreateSessionRequest(game_id="warzone", player_slot="player2", gamertag="BravoGG", twitch_login="bravogg", sandbox_id="room-1")
    assert live.sandbox is True and live.sandbox_id == "room-1" and live.to_params().session_kind == "live"
    assert live.to_params().vod_url is None

    with pytest.raises(ValueError):
        CreateSessionRequest(
            game_id="warzone", player_slot="player1", gamertag="A", twitch_login="a",
            sandbox=True, h2h_match_id="aaaaaaa1-0000-4000-8000-000000000001",
        )
    with pytest.raises(ValueError):
        CreateSessionRequest(game_id="warzone", player_slot="player1", gamertag="A", twitch_login="a")
    with pytest.raises(ValueError):
        CreateSessionRequest(
            game_id="warzone", player_slot="player1", gamertag="A", twitch_login="a",
            sandbox=True, vod_url="https://evil.example.com/videos/123",
        )
    with pytest.raises(ValueError):
        CreateSessionRequest(
            game_id="warzone", player_slot="player1", gamertag="A", twitch_login="a",
            sandbox=True, vod_url="https://www.twitch.tv/novaclutch",
        )


# ---------------------------------------------------------------------------
# Sandbox session: zero writes, real boxes/confidences, frame endpoint
# ---------------------------------------------------------------------------
def test_sandbox_session_never_writes_and_exposes_boxes_confidences_integrity():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(sandbox_params("pubg"))
    snap = session.snapshot()
    assert snap["sandbox"] is True and snap["sandbox_id"] == "sbx_test_1"
    assert snap["scope_key"] == "sandbox:sbx_test_1:player1"
    assert snap["settlement_id"] is None and snap["settlement_status"] is None
    assert repo.settlements == []  # open_settlement skipped (zero wallet/escrow impact)
    assert repo.states_for(snap["scope_key"]) == []

    # PUBG live boxes (bundled template ids: live_kills, live_alive).
    ocr.responses["live_kills"] = [OcrBlock("KILLED 7", 0.91, BBox(0.1, 0.1, 0.5, 0.5))]
    ocr.responses["live_alive"] = [
        OcrBlock("ALIVE 42", 0.86, BBox(0.1, 0.1, 0.8, 0.5)),
        OcrBlock("NovaClutch", 0.94, BBox(0.1, 0.55, 0.8, 0.9)),
    ]
    frame = dark_frame()
    for i in range(30):
        session.ingest_frame(frame, i / 10.0)

    assert repo.telemetry == [] and repo.signals == [] and repo.states == []
    assert repo.watch_syncs == [] and repo.finalizes == []
    assert session.frames_ingested == 30 and session.persist_errors == 0
    snap = session.snapshot()
    assert snap["last_confidences"]["kills"] == pytest.approx(0.91, abs=1e-3)
    assert snap["last_frame_size"] == {"width": 160, "height": 90}
    boxes = snap["last_boxes"]
    assert len(boxes) >= 2
    kill_box = next(b for b in boxes if b["roi_id"] == "live_kills" and "KILLED" in b["text"])
    assert kill_box["confidence"] == 0.91 and kill_box["w"] > 0 and kill_box["h"] > 0
    assert 0.0 <= kill_box["x"] <= 1.0 and 0.0 <= kill_box["y"] <= 1.0
    assert kill_box["x_pct"] == round(kill_box["x"] * 100, 3)
    tag_box = next(b for b in boxes if b["text"] == "NovaClutch")
    assert tag_box["gamertag_match"] is True
    assert snap["integrity"]["review_state"] == "NONE" and snap["integrity"]["frames_ingested"] == 30
    assert snap["integrity"]["game_state"] == snap["game_state"] and "flags" in snap["integrity"]
    assert snap["capture"]["mode"] == "live" and snap["capture"]["sandbox"] is True

    frame_snap = session.frame_snapshot()
    assert frame_snap["has_frame"] is True
    assert frame_snap["image_data_url"].startswith("data:image/jpeg;base64,")
    assert frame_snap["width"] == 160 and frame_snap["height"] == 90
    assert frame_snap["boxes"] == boxes and frame_snap["confidences"]["kills"] == pytest.approx(0.91, abs=1e-3)


def test_sandbox_frame_endpoint_and_create_session_api():
    ocr = FakeVisionOcr()
    hub = make_hub(ocr=ocr, repo=FakeRepository())
    app = FastAPI()
    app.include_router(vision_router)
    app.dependency_overrides[get_vision_hub] = lambda: hub
    client = TestClient(app)

    created = client.post("/vision/sessions", json={
        "game_id": "warzone", "player_slot": "player2", "gamertag": "BravoGG",
        "twitch_login": "bravogg", "sandbox": True, "sandbox_id": "room-live-1",
    })
    assert created.status_code == 201, created.text
    body = created.json()
    session_id = body["session_id"]
    assert body["sandbox"] is True and body["sandbox_id"] == "room-live-1"
    assert body["scope_key"] == "sandbox:room-live-1:player2" and body["settlement_id"] is None

    empty = client.get(f"/vision/sessions/{session_id}/frame")
    assert empty.status_code == 200 and empty.json()["has_frame"] is False

    ocr.responses["live_kills"] = [OcrBlock("5", 0.93, BBox(0.2, 0.2, 0.6, 0.6))]
    pushed = client.post(f"/vision/sessions/{session_id}/frames", json={"image_base64": b64_frame(), "timestamp": 1.0})
    assert pushed.status_code == 200, pushed.text
    frame = client.get(f"/vision/sessions/{session_id}/frame").json()
    assert frame["has_frame"] is True and frame["image_data_url"].startswith("data:image/jpeg;base64,")
    assert frame["boxes"] and any(b["roi_id"] == "live_kills" and b["text"] == "5" for b in frame["boxes"])
    assert frame["confidences"]["kills"] == pytest.approx(0.93, abs=1e-3)
    assert frame["integrity"]["review_state"] in {"NONE", "INTERRUPTED_REVIEW", "OK"}
    assert client.get("/vision/sessions/does-not-exist/frame").status_code == 404

    # Invalid scope / VOD URL payloads are rejected by Pydantic (422).
    bad = client.post("/vision/sessions", json={
        "game_id": "warzone", "player_slot": "player1", "gamertag": "A", "twitch_login": "a",
        "sandbox": True, "h2h_match_id": "aaaaaaa1-0000-4000-8000-000000000001",
    })
    assert bad.status_code == 422
    bad_vod = client.post("/vision/sessions", json={
        "game_id": "warzone", "player_slot": "player1", "gamertag": "A", "twitch_login": "a",
        "sandbox": True, "vod_url": "https://example.com/not-twitch",
    })
    assert bad_vod.status_code == 422
    assert hub.health()["sandbox_sessions"] == 1


# ---------------------------------------------------------------------------
# Recorded Twitch VOD capture (resolver + one-pass capture thread)
# ---------------------------------------------------------------------------
def test_streamlink_resolver_handles_twitch_vod_urls(monkeypatch):
    seen = {}

    class FakeStream:
        metadata = {"title": "Ranked VOD"}

        def to_url(self):
            return "https://video-weaver.example/vod.m3u8"

    class FakeStreamlink:
        def set_option(self, *args, **kwargs):
            pass

        def streams(self, url):
            seen["url"] = url
            return {"720p60": FakeStream(), "360p": FakeStream()}

    import types

    monkeypatch.setitem(sys.modules, "streamlink", types.SimpleNamespace(Streamlink=FakeStreamlink))
    info = StreamlinkResolver(quality="720p60").resolve("https://www.twitch.tv/videos/2233445566?t=1h")
    assert seen["url"] == "https://www.twitch.tv/videos/2233445566"
    assert info.live is True and info.hls_url == "https://video-weaver.example/vod.m3u8"
    assert info.source == "streamlink:vod:720p60" and info.channel == "vod:2233445566"
    assert info.title == "Ranked VOD"

    monkeypatch.setitem(sys.modules, "streamlink", types.SimpleNamespace(Streamlink=lambda: types.SimpleNamespace(
        set_option=lambda *a, **k: None, streams=lambda url: {},
    )))
    missing = StreamlinkResolver(quality="720p60").resolve("https://www.twitch.tv/videos/999")
    assert missing.live is False and "deleted" in (missing.error or "").lower() and "404" in (missing.error or "")


def test_vod_capture_thread_reads_once_and_marks_complete(monkeypatch):
    class FakeCapture:
        def __init__(self, *args, **kwargs):
            self.n = 0

        def isOpened(self):
            return True

        def set(self, *args, **kwargs):
            pass

        def read(self):
            if self.n < 4:
                self.n += 1
                return True, np.zeros((36, 64, 3), dtype=np.uint8)
            return False, None

        def release(self):
            self.released = True

    import vision_worker as vw

    monkeypatch.setattr(vw.cv2, "VideoCapture", lambda *a, **k: FakeCapture())
    # Patch the resolver used inside StreamlinkCaptureThread (imported from stream_worker at call time).
    import stream_worker as sw

    monkeypatch.setattr(sw.StreamlinkResolver, "resolve", lambda self, url: StreamInfo(
        live=True, channel="vod:2233445566", hls_url="https://video.example/vod.m3u8", source="streamlink:vod:720p60",
    ))

    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(sandbox_params(
        "warzone", auto_capture=True, session_kind="vod", vod_url="https://www.twitch.tv/videos/2233445566",
    ))
    deadline = time.time() + 5.0
    while time.time() < deadline and not session.capture_complete:
        time.sleep(0.02)
    assert session.capture_complete is True, session.capture_error
    assert session.frames_ingested == 4
    assert session.capture_error is None
    assert session.last_frame_at is not None and session.last_frame_at > 0
    snap = session.snapshot()
    assert snap["capture"]["mode"] == "vod" and snap["capture"]["complete"] is True
    assert snap["capture"]["running"] is False and snap["sandbox"] is True
    assert repo.settlements == [] and repo.states == [] and repo.telemetry == []


# ---------------------------------------------------------------------------
# AI Game Mapper: Owner-saved mapper rows compiled and scored by the engine
# ---------------------------------------------------------------------------
def mapper_rows() -> list[dict]:
    return [
        {
            "game_id": "warzone", "name": "vanta-mapper-kills", "version": 1, "hud_type": "kills",
            "frame_width": 1920, "frame_height": 1080, "is_active": True,
            "preprocessing": {"mapper": {"saved_by": "owner", "source": "live_sandbox"}},
            "regions": [
                {"id": "mapper_kills_1", "role": "live", "field": "kills", "parser": "int",
                 "x": 0.80, "y": 0.10, "w": 0.08, "h": 0.05, "x_pct": 80.0, "y_pct": 10.0,
                 "anchor": "gamertag_locked", "row_locked": True, "preprocess": {"scale": 3.0, "threshold": "adaptive"}},
                {"id": "mapper_match_end_2", "role": "live", "field": "match_end", "parser": "presence",
                 "x": 0.40, "y": 0.80, "w": 0.20, "h": 0.08, "anchor": "fixed", "row_locked": False,
                 "preprocess": {"scale": 3.0, "threshold": "adaptive"}},
            ],
        },
        {
            "game_id": "warzone", "name": "vanta-mapper-scoreboard", "version": 1, "hud_type": "scoreboard",
            "frame_width": 1920, "frame_height": 1080, "is_active": True,
            "preprocessing": {"mapper": {"saved_by": "owner", "source": "upload"}},
            "regions": [
                {"id": "mapper_damage_1", "role": "summary", "field": "damage", "parser": "int", "final": True,
                 "x": 0.10, "y": 0.50, "w": 0.12, "h": 0.05, "row_locked": True, "anchor": "gamertag_locked",
                 "preprocess": {"scale": 3.0, "threshold": "adaptive"}},
            ],
        },
    ]


def crop_block(region: dict, text: str, conf: float = 0.9) -> OcrBlock:
    """A block in crop-normalized coordinates for a mapper region."""
    return OcrBlock(text=text, confidence=conf, bbox=BBox(0.15, 0.2, 0.65, 0.7))


def test_mapper_rows_are_loaded_without_code_changes_and_override_live_regions():
    rows = mapper_rows()
    assert all(is_vision_row(row) for row in rows)
    profile = compile_profile("warzone", rows, fallback_rows=bundled_template_rows("warzone"))
    assert [r["id"] for r in profile.live_regions] == ["mapper_kills_1", "mapper_match_end_2"]
    assert [r["id"] for r in profile.summary_regions] == ["mapper_damage_1"]
    assert profile.family == "warzone"  # metadata survives from the packaged fallback
    assert profile.template_source == "database"

    # TemplateLoader uses DB rows when the repository returns the mapper rows.
    class Repo:
        def fetch_active_rows(self, game_id):
            return rows if game_id == "warzone" else []

    loaded = TemplateLoader(repository=Repo()).load("warzone")
    assert loaded.source == "database"
    assert [r["id"] for r in loaded.profile.live_regions] == ["mapper_kills_1", "mapper_match_end_2"]

    # A mapper-only row for a game with no packaged rows still compiles safely.
    only = compile_profile("mystery_game", rows)
    assert only.family == "default" and len(only.live_regions) == 2 and len(only.summary_regions) == 1


def test_engine_scores_mapper_boxes_and_match_end_trigger_triggers_end_burst():
    rows = mapper_rows()
    profile = compile_profile("warzone", rows)
    ocr = FakeVisionOcr()
    pipeline = VisionPipeline(profile, ocr, None, gamertag="NovaClutch", player_side="left")
    frame = np.zeros((180, 320, 3), dtype=np.uint8)

    # Normal sample: kills box read, match-end box empty.
    ocr.responses = {
        "mapper_kills_1": [crop_block(rows[0]["regions"][0], "14", 0.88)],
        "mapper_match_end_2": [],
    }
    analysis = pipeline.analyze(frame, mode="normal", timestamp=1.0)
    assert analysis.live.get("kills") == 14
    assert analysis.confidences["kills"] == pytest.approx(0.88, abs=1e-3)
    assert analysis.flags["end_screen"] is False and analysis.trigger_burst is False
    kills_box = next(b for b in analysis.boxes if b["roi_id"] == "mapper_kills_1")
    # Full-frame normalized coordinates: roi.x(0.80) + crop(0.15)*roi.w(0.08) = 0.812
    assert kills_box["x"] == pytest.approx(0.812, abs=1e-3)
    assert kills_box["y"] == pytest.approx(0.10 + 0.2 * 0.05, abs=1e-3)
    assert kills_box["x_pct"] == pytest.approx(81.2, abs=0.05)
    assert analysis.frame_size == {"width": 320, "height": 180}

    # Normal sample with text in the Match End Trigger box -> end_screen + end burst.
    ocr.responses["mapper_match_end_2"] = [crop_block(rows[0]["regions"][1], "FINAL", 0.92)]
    end_sample = pipeline.analyze(frame, mode="normal", timestamp=2.0)
    assert end_sample.flags["end_screen"] is True
    assert end_sample.trigger_burst is True and end_sample.trigger_kind == "end"
    assert end_sample.live.get("kills") == 14
    assert end_sample.confidences["match_end"] == pytest.approx(0.92, abs=1e-3)
    assert any(b["roi_id"] == "mapper_match_end_2" and b["text"] == "FINAL" for b in end_sample.boxes)

    # 60 FPS rewind burst on the end screen: summary/scoreboard box read as a field.
    ocr.responses["mapper_damage_1"] = [crop_block(rows[1]["regions"][0], "1850", 0.84)]
    burst = pipeline.analyze(
        frame, mode="burst", burst_kind="end", timestamp=1.96, read_banners=False,
        preset_flags=dict(end_sample.flags),
    )
    assert burst.summary.get("damage") == 1850
    assert burst.confidences["damage"] == pytest.approx(0.84, abs=1e-3)
    assert burst.burst_kind == "end"
    assert any(b["roi_id"] == "mapper_damage_1" and b["text"] == "1850" for b in burst.boxes)


def test_engine_mapper_summary_scoreboard_scan_mode_reads_on_scoreboard_burst():
    rows = mapper_rows()
    # Move the damage box into the scoreboard scan mode (role 'scoreboard').
    rows[1]["regions"][0]["role"] = "scoreboard"
    profile = compile_profile("warzone", rows)
    ocr = FakeVisionOcr({"mapper_damage_1": [crop_block(rows[1]["regions"][0], "2400", 0.9)]})
    pipeline = VisionPipeline(profile, ocr, None, gamertag="NovaClutch")
    burst = pipeline.analyze(
        np.zeros((90, 160, 3), dtype=np.uint8), mode="burst", burst_kind="scoreboard",
        timestamp=3.0, read_banners=False, preset_flags={},
    )
    assert burst.scoreboard.get("damage") == 2400
    assert burst.confidences["damage"] == pytest.approx(0.9, abs=1e-3)
    assert burst.burst_kind == "scoreboard"


def test_mapper_summary_with_scan_scoreboard_reads_on_mid_match_scoreboard_burst():
    # Owner-mapped Scoreboard / End-of-Match boxes use role=summary + scan=scoreboard.
    rows = mapper_rows()
    rows[1]["regions"][0]["scan"] = "scoreboard"
    profile = compile_profile("warzone", rows)
    ocr = FakeVisionOcr({"mapper_damage_1": [crop_block(rows[1]["regions"][0], "2400", 0.9)]})
    pipeline = VisionPipeline(profile, ocr, None, gamertag="NovaClutch")
    frame = np.zeros((90, 160, 3), dtype=np.uint8)
    burst = pipeline.analyze(
        frame, mode="burst", burst_kind="scoreboard", timestamp=3.0, read_banners=False, preset_flags={},
    )
    assert burst.scoreboard.get("damage") == 2400
    assert burst.confidences["damage"] == pytest.approx(0.9, abs=1e-3)


def test_mapper_rows_win_over_bundled_rows_and_drive_summary_required():
    bundled = bundled_template_rows("warzone")
    # TemplateLoader returns every active row for the game (bundled + Owner mapper rows).
    profile = compile_profile("warzone", bundled + mapper_rows(), fallback_rows=bundled)
    assert profile.live_regions[0]["id"] == "mapper_kills_1"
    assert profile.live_regions[0]["mapper"] is True
    assert profile.summary_regions[0]["id"] == "mapper_damage_1"
    assert profile.summary_regions[0]["mapper"] is True
    # The Owner's mapped scoreboard fields become the required summary fields,
    # so a Warzone mapping storing contracts (not objectives) finalizes cleanly.
    assert profile.summary_required == ["damage"]
    with_contracts = mapper_rows()
    with_contracts[1]["regions"] = [
        {**with_contracts[1]["regions"][0], "id": "mapper_contracts_1", "field": "contracts"},
        {**with_contracts[1]["regions"][0], "id": "mapper_damage_2", "field": "damage"},
    ]
    profile2 = compile_profile("warzone", bundled + with_contracts, fallback_rows=bundled)
    assert profile2.summary_required == ["contracts", "damage"]
    assert [r["id"] for r in profile2.summary_regions][:2] == ["mapper_contracts_1", "mapper_damage_2"]


def test_mapper_gamertag_row_locked_box_follows_gamertag_row_y():
    rows = mapper_rows()
    profile = compile_profile("warzone", rows)
    ocr = FakeVisionOcr({
        "mapper:rowlock": [OcrBlock("NovaClutch", 0.96, BBox(0.10, 0.48, 0.30, 0.54))],
        "mapper_kills_1": [crop_block(rows[0]["regions"][0], "21", 0.9)],
        "mapper_match_end_2": [],
    })
    pipeline = VisionPipeline(profile, ocr, None, gamertag="NovaClutch")
    frame = np.zeros((180, 320, 3), dtype=np.uint8)
    analysis = pipeline.analyze(frame, mode="normal", timestamp=1.0)
    assert analysis.live.get("kills") == 21
    assert analysis.anchors_used.get("kills") == "mapper_row_lock"
    box = next(b for b in analysis.boxes if b["roi_id"] == "mapper_kills_1")
    # Row-locked ROI y = row centre 0.51 - h/2 0.025 = 0.485; crop y 0.2 * 0.05 = 0.01.
    assert box["y"] == pytest.approx(0.495, abs=1e-3)


def test_non_sandbox_vod_404_raises_vod_disabled_signal(monkeypatch):
    import stream_worker as sw
    import vision_worker as vw  # noqa: F401

    monkeypatch.setattr(sw.StreamlinkResolver, "resolve", lambda self, url: StreamInfo(
        live=False, channel="vod:999", hls_url=None, source="streamlink:vod:720p60",
        error="Twitch VOD is unavailable or deleted (404 Gone).",
    ))
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    params = SessionParams(
        game_id="warzone", scope=MatchScope(h2h_match_id="aaaaaaa1-0000-4000-8000-000000000001"),
        player_slot="player1", gamertag="NovaClutch", twitch_login="novaclutch", team_size=1,
        auto_capture=True, session_kind="vod", vod_url="https://www.twitch.tv/videos/999",
    )
    session = hub.create_session(params)
    deadline = time.time() + 5.0
    while time.time() < deadline and not repo.signals:
        time.sleep(0.02)
    signal = next((s for s in repo.signals if s.get("signal_type") == "vod_disabled"), None)
    assert signal is not None, repo.signals
    assert signal.get("severity") == "high" and "Deleted VOD (404)" in (signal.get("detail") or "")
    assert signal.get("h2h_match_id") == "aaaaaaa1-0000-4000-8000-000000000001"
    assert session.capture_error and "404" in session.capture_error
