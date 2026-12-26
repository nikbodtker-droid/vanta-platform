"""Module E Evidence Locker tests — PNG crop, 10s MP4 ring export, Storage, Twitch clip, 7-day purge."""

from __future__ import annotations

import hashlib
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import cv2
import httpx
import numpy as np
import pytest

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from evidence_locker import EvidenceConfig, EvidenceLocker, EvidenceLockerError  # noqa: E402
from vision_engine import FrameRingBuffer  # noqa: E402
from vision_templates import TemplateLoader  # noqa: E402
from vision_worker import MatchScope  # noqa: E402


def make_frame(width: int = 640, height: int = 360) -> np.ndarray:
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    frame[:, : width // 2] = (30, 120, 220)
    frame[:, width // 2 :] = (220, 120, 30)
    cv2.putText(frame, "NovaClutch", (20, 40), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 2)
    return frame


class FakeRepo:
    configured = True

    def __init__(self, evidence: list[dict] | None = None) -> None:
        self.evidence: list[dict] = list(evidence or [])
        self.purged: list[tuple] = []
        self._seq = 0

    def insert_evidence(self, row: dict):
        self._seq += 1
        saved = {"id": f"ev-{self._seq}", **dict(row)}
        self.evidence.append(saved)
        return [saved]

    def fetch_purgeable_evidence(self, now_iso: str):
        return [
            dict(e)
            for e in self.evidence
            if e.get("purge_after") and not e.get("purged_at") and not e.get("dispute_case_id")
        ]

    def mark_evidence_purged(self, artifact_id: str, now_iso: str, note: str | None = None):
        self.purged.append((artifact_id, now_iso, note))
        for row in self.evidence:
            if row.get("id") == artifact_id:
                row["purged_at"] = now_iso
        return None


class FakeSession:
    def __init__(self, game_id: str = "pubg", player_slot: str = "player1") -> None:
        self.session_id = "vs_test123"
        self.params = None
        self.scope = MatchScope(h2h_match_id="aaaaaaa1-0000-4000-8000-000000000001")
        self.scope_key = f"h2h:aaaaaaa1-0000-4000-8000-000000000001:{player_slot}"
        self.player_slot = player_slot
        self.gamertag = "NovaClutch"
        self.twitch_login = "novaclutch"
        self.twitch_user_id = "1001"
        self.profile = TemplateLoader().load(game_id).profile
        self.config = type("Cfg", (), {"ring_fps": 60.0})()
        self.ring = FrameRingBuffer(fps=60.0, retain_seconds=15.0)
        self.last_frame = make_frame()
        self.round_no = 0


def storage_transport(calls: list[httpx.Request], *, fail_delete: bool = False):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.method == "DELETE":
            return httpx.Response(500 if fail_delete else 200, json={"ok": not fail_delete})
        return httpx.Response(200, json={"Key": request.url.path})

    return httpx.MockTransport(handler)


def helix_transport(calls: list[httpx.Request], *, status: int = 202, clip_id: str = "ClipBackup123"):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path == "/oauth2/token":
            return httpx.Response(200, json={"access_token": "app-token", "expires_in": 3600})
        if request.url.path == "/helix/users":
            return httpx.Response(200, json={"data": [{"id": "1001", "login": "novaclutch"}]})
        if request.url.path == "/helix/clips":
            if status >= 400:
                return httpx.Response(status, text="error")
            return httpx.Response(status, json={"data": [{"id": clip_id, "edit_url": f"https://clips.twitch.tv/edit/{clip_id}"}]})
        return httpx.Response(404)

    return httpx.MockTransport(handler)


def make_locker(*, storage_calls=None, helix_calls=None, helix_status=202, clip_id="ClipBackup123", bucket="vision-evidence", purge_days=7, client_creds=True, now=1_800_000_000.0):
    storage_calls = storage_calls if storage_calls is not None else []
    helix_calls = helix_calls if helix_calls is not None else []
    config = EvidenceConfig(
        bucket=bucket,
        purge_days=purge_days,
        clip_seconds=10.0,
        twitch_client_id="client-id" if client_creds else None,
        twitch_client_secret="client-secret" if client_creds else None,
    )
    return EvidenceLocker(
        supabase_url="https://project.supabase.test",
        service_role_key="service-key",
        config=config,
        storage_client=httpx.Client(transport=storage_transport(storage_calls)),
        helix_client=httpx.Client(transport=helix_transport(helix_calls, status=helix_status, clip_id=clip_id)),
        clock=lambda: now,
    )


def test_crop_scoreboard_png_is_a_cropped_png_with_gamertag_area():
    profile = TemplateLoader().load("pubg").profile
    frame = make_frame(1280, 720)
    data = EvidenceLocker.crop_scoreboard_png(frame, profile)
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    decoded = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    assert decoded is not None
    assert decoded.shape != frame.shape and decoded.shape[0] < frame.shape[0]
    assert decoded.shape[0] > 40 and decoded.shape[1] > 40
    # full-frame fallback for a profile without regions / empty frame guard
    tiny = TemplateLoader().load("pubg").profile
    full = EvidenceLocker.crop_scoreboard_png(make_frame(200, 100), tiny)
    assert full[:8] == b"\x89PNG\r\n\x1a\n"
    try:
        EvidenceLocker.crop_scoreboard_png(np.zeros((0, 0, 3), dtype=np.uint8), profile)
        raise AssertionError("expected ValueError for empty frame")
    except ValueError:
        pass


def test_gamertag_highlight_box_is_relative_to_cropped_png_and_recorded():
    frame = make_frame(1280, 720)
    profile = TemplateLoader().load("pubg").profile
    x1, y1, x2, y2 = EvidenceLocker._crop_rect(frame, profile)
    w, h = frame.shape[1], frame.shape[0]
    # A gamertag box plus two same-row stat boxes inside the cropped scoreboard PNG.
    bx1 = (x1 + (x2 - x1) * 0.25) / w
    by1 = (y1 + (y2 - y1) * 0.25) / h
    bx2 = (x1 + (x2 - x1) * 0.85) / w
    by2 = (y1 + (y2 - y1) * 0.33) / h
    boxes = [
        {"text": "NovaClutch", "x": bx1, "y": by1, "w": (bx2 - bx1) * 0.5, "h": by2 - by1, "gamertag_match": True},
        {"text": "7", "x": bx1 + (bx2 - bx1) * 0.6, "y": by1, "w": (bx2 - bx1) * 0.4, "h": by2 - by1, "gamertag_match": False},
        {"text": "other row", "x": bx1, "y": 0.9, "w": 0.1, "h": 0.02, "gamertag_match": False},
    ]
    box = EvidenceLocker.gamertag_highlight_box(frame, profile, boxes)
    assert box is not None
    assert box["x_pct"] == pytest.approx(25.0, abs=0.6) and box["y_pct"] == pytest.approx(25.0, abs=0.6)
    assert box["w_pct"] == pytest.approx(60.0, abs=0.6) and box["h_pct"] == pytest.approx(8.0, abs=0.6)
    assert box["x_pct"] + box["w_pct"] <= 100.01 and box["y_pct"] + box["h_pct"] <= 100.01
    assert EvidenceLocker.gamertag_highlight_box(frame, profile, []) is None
    assert EvidenceLocker.gamertag_highlight_box(frame, profile, [boxes[1], boxes[2]]) is None


def test_capture_records_real_highlight_box_in_png_metadata():
    locker = make_locker(storage_calls=[], helix_calls=[])
    session = FakeSession("pubg")
    frame = make_frame(160, 90)
    x1, y1, x2, y2 = EvidenceLocker._crop_rect(frame, session.profile)
    w, h = frame.shape[1], frame.shape[0]
    bx1 = (x1 + (x2 - x1) * 0.25) / w
    by1 = (y1 + (y2 - y1) * 0.25) / h
    bx2 = (x1 + (x2 - x1) * 0.85) / w
    by2 = (y1 + (y2 - y1) * 0.33) / h
    session.last_frame = frame
    session.last_boxes = [{"x": bx1, "y": by1, "w": bx2 - bx1, "h": by2 - by1, "gamertag_match": True}]
    artifacts = locker.capture_end_of_match(session, 1_800_000_000.0, FakeRepo())
    png = next(row for row in artifacts if row["label"] == "gamertag_scoreboard")
    highlight = png["metadata"].get("highlight_box")
    assert highlight is not None
    assert highlight["x_pct"] == pytest.approx(25.0, abs=0.8) and highlight["y_pct"] == pytest.approx(25.0, abs=0.8)
    assert highlight["w_pct"] == pytest.approx(60.0, abs=0.8) and highlight["h_pct"] == pytest.approx(8.0, abs=0.8)
    assert png["metadata"]["gamertag_row_pct"] == highlight["y_pct"]


def test_export_ring_clip_writes_mp4_from_final_seconds():
    ring = FrameRingBuffer(fps=60.0, retain_seconds=15.0, jpeg_quality=70)
    frame = make_frame(160, 90)
    for index in range(0, 180):
        ring.append(frame, index / 60.0)
    data = EvidenceLocker.export_ring_clip(ring, 3.0, fps=30.0, seconds=1.5)
    assert data is not None and len(data) > 500
    assert b"ftyp" in data[:64]
    # empty window returns None rather than raising
    assert EvidenceLocker.export_ring_clip(FrameRingBuffer(fps=60.0), 100.0, fps=30.0, seconds=10.0) is None


def test_upload_and_delete_storage_object_use_service_key_and_bucket_path():
    calls: list[httpx.Request] = []
    locker = make_locker(storage_calls=calls)
    uploaded = locker.upload_bytes("vision-evidence", "h2h/m1/player1/scoreboard.png", b"png-bytes", "image/png")
    assert uploaded == {
        "bucket": "vision-evidence",
        "path": "h2h/m1/player1/scoreboard.png",
        "url": "https://project.supabase.test/storage/v1/object/vision-evidence/h2h/m1/player1/scoreboard.png",
    }
    req = calls[0]
    assert req.method == "POST"
    assert req.headers["authorization"] == "Bearer service-key"
    assert req.headers["apikey"] == "service-key"
    assert req.headers["content-type"] == "image/png"
    assert req.headers["x-upsert"] == "true"
    assert req.content == b"png-bytes"
    assert locker.delete_storage_object("vision-evidence", "h2h/m1/player1/scoreboard.png") is True
    assert calls[1].method == "DELETE"
    assert calls[1].url.path.endswith("/storage/v1/object/vision-evidence/h2h/m1/player1/scoreboard.png")


def test_upload_failure_raises_evidence_locker_error():
    transport = httpx.MockTransport(lambda request: httpx.Response(413, text="too large"))
    locker = EvidenceLocker(
        supabase_url="https://project.supabase.test",
        service_role_key="key",
        config=EvidenceConfig(),
        storage_client=httpx.Client(transport=transport),
    )
    try:
        locker.upload_bytes("b", "p", b"x", "video/mp4")
        raise AssertionError("expected EvidenceLockerError")
    except EvidenceLockerError as exc:
        assert "413" in str(exc)


def test_create_backup_clip_calls_helix_clips_with_app_token():
    calls: list[httpx.Request] = []
    locker = make_locker(helix_calls=calls)
    clip = locker.create_backup_clip(broadcaster_id="1001", title="VANTA end-of-match backup")
    assert clip == {
        "id": "ClipBackup123",
        "edit_url": "https://clips.twitch.tv/edit/ClipBackup123",
        "url": "https://clips.twitch.tv/ClipBackup123",
        "broadcaster_id": "1001",
    }
    token_req = calls[0]
    assert token_req.url.path == "/oauth2/token"
    assert "grant_type=client_credentials" in token_req.content.decode()
    clip_req = calls[1]
    assert clip_req.method == "POST"
    assert clip_req.url.path == "/helix/clips"
    assert clip_req.url.params["broadcaster_id"] == "1001"
    assert clip_req.url.params["title"] == "VANTA end-of-match backup"
    assert clip_req.headers["authorization"] == "Bearer app-token"
    assert clip_req.headers["client-id"] == "client-id"

    # login lookup fallback when no broadcaster id is given
    calls.clear()
    clip2 = locker.create_backup_clip(login="@NovaClutch")
    assert clip2 and clip2["broadcaster_id"] == "1001"
    lookup = [c for c in calls if c.url.path == "/helix/users"]
    assert lookup and lookup[0].url.params["login"] == "novaclutch"
    # token is cached between calls
    assert len([c for c in calls if c.url.path == "/oauth2/token"]) == 0


def test_create_backup_clip_requires_credentials_and_rejects_errors():
    no_creds = make_locker(client_creds=False)
    assert no_creds.create_backup_clip(broadcaster_id="1001") is None
    failing = make_locker(helix_status=400)
    try:
        failing.create_backup_clip(broadcaster_id="1001")
        raise AssertionError("expected EvidenceLockerError")
    except EvidenceLockerError as exc:
        assert "400" in str(exc)


def test_capture_end_of_match_records_png_mp4_and_twitch_clip_with_purge_after():
    storage_calls: list[httpx.Request] = []
    helix_calls: list[httpx.Request] = []
    locker = make_locker(storage_calls=storage_calls, helix_calls=helix_calls, bucket="vision-evidence", purge_days=7)
    session = FakeSession("pubg")
    frame = make_frame(160, 90)
    base = 1_800_000_000.0
    for index in range(0, 90):
        session.ring.append(frame, base + index / 60.0)
    session.last_frame = frame
    repo = FakeRepo()
    artifacts = locker.capture_end_of_match(session, base + 1.5, repo, final_result={"outcome": "victory"})
    assert len(artifacts) == 3
    by_label = {row["label"]: row for row in artifacts}
    png = by_label["gamertag_scoreboard"]
    assert png["artifact_type"] == "screenshot" and png["mime_type"] == "image/png"
    assert png["storage_bucket"] == "vision-evidence"
    assert png["storage_path"].startswith("h2h/aaaaaaa1-0000-4000-8000-000000000001/player1/scoreboard-")
    assert png["storage_path"].endswith(".png")
    assert len(png["sha256"]) == 64 and png["byte_size"] > 0
    assert png["purge_after"].startswith("2027-01-22")  # now 1_800_000_000 + 7 days
    assert png["metadata"]["gamertag"] == "NovaClutch" and png["metadata"]["purge_days"] == 7
    clip = by_label["ring_buffer_10s"]
    assert clip["artifact_type"] == "clip" and clip["mime_type"] == "video/mp4"
    assert float(clip["video_seconds"]) == 10.0
    assert clip["storage_path"].startswith("h2h/aaaaaaa1-0000-4000-8000-000000000001/player1/ring-10s-")
    twitch = by_label["backup_twitch_clip"]
    assert twitch["artifact_type"] == "clip" and twitch["source"] == "twitch_helix"
    assert twitch["twitch_clip_id"] == "ClipBackup123"
    assert twitch["url"] == "https://clips.twitch.tv/ClipBackup123"
    assert twitch["purge_after"] == png["purge_after"]
    # storage uploads: PNG + MP4; helix: token + clips
    uploads = [c for c in storage_calls if c.method == "POST"]
    assert len(uploads) == 2
    assert uploads[0].headers["content-type"] == "image/png"
    assert uploads[1].headers["content-type"] == "video/mp4"
    assert len([c for c in helix_calls if c.url.path == "/helix/clips"]) == 1
    assert len(repo.evidence) == 3 and all(str(row["id"]).startswith("ev-") for row in repo.evidence)


def test_capture_end_of_match_survives_twitch_and_storage_failures():
    failing_storage = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(503, text="down")))
    failing_helix = httpx.Client(transport=httpx.MockTransport(lambda request: httpx.Response(503, text="down")))
    locker = EvidenceLocker(
        supabase_url="https://project.supabase.test",
        service_role_key="key",
        config=EvidenceConfig(twitch_client_id="id", twitch_client_secret="secret"),
        storage_client=failing_storage,
        helix_client=failing_helix,
    )
    session = FakeSession("pubg")
    frame = make_frame(160, 90)
    for index in range(0, 90):
        session.ring.append(frame, 9.0 + index / 60.0)
    artifacts = locker.capture_end_of_match(session, 10.5, FakeRepo())
    assert artifacts == []  # failures logged, never raised
    # NullVisionRepository / unconfigured repo still builds rows locally
    null_repo = type("NullRepo", (), {"configured": False})()
    locker2 = make_locker()
    built = locker2.capture_end_of_match(session, 10.5, null_repo)
    assert len(built) == 3


def test_purge_expired_deletes_storage_and_skips_disputed_evidence():
    storage_calls: list[httpx.Request] = []
    locker = make_locker(storage_calls=storage_calls)
    repo = FakeRepo(
        [
            {"id": "ev-1", "artifact_type": "screenshot", "storage_bucket": "vision-evidence", "storage_path": "p/a.png", "purge_after": "2027-01-01T00:00:00Z"},
            {"id": "ev-2", "artifact_type": "clip", "storage_bucket": "vision-evidence", "storage_path": "p/b.mp4", "purge_after": "2027-01-01T00:00:00Z"},
            {"id": "ev-3", "artifact_type": "clip", "source": "twitch_helix", "twitch_clip_id": "Clip1", "url": "https://clips.twitch.tv/Clip1", "purge_after": "2027-01-01T00:00:00Z"},
            {"id": "ev-4", "artifact_type": "screenshot", "storage_bucket": "vision-evidence", "storage_path": "p/c.png", "purge_after": "2027-01-01T00:00:00Z", "dispute_case_id": "case-1"},
        ]
    )
    result = locker.purge_expired(repo, now=1_800_000_000.0)
    assert result == {"checked": 3, "purged": 3, "failed": 0}
    deletes = [c for c in storage_calls if c.method == "DELETE"]
    assert len(deletes) == 2
    assert repo.evidence[3].get("purged_at") is None  # disputed artifact stays locked
    notes = {artifact_id: note for artifact_id, _now, note in repo.purged}
    assert notes["ev-1"] == "purged_after_7d"
    assert notes["ev-3"] == "twitch_clip_link_purged_locally"
    # delete failure leaves the row un-purged
    failing = make_locker(storage_calls=[])
    failing._storage_client = httpx.Client(transport=storage_transport([], fail_delete=True))
    repo2 = FakeRepo([{"id": "ev-9", "storage_bucket": "vision-evidence", "storage_path": "p/fail.png", "purge_after": "2027-01-01T00:00:00Z"}])
    failed = failing.purge_expired(repo2, now=1_800_000_000.0)
    assert failed == {"checked": 1, "purged": 0, "failed": 1} and repo2.purged == []
    # unconfigured repo is a no-op
    assert locker.purge_expired(type("NullRepo", (), {"configured": False})()) == {"checked": 0, "purged": 0, "failed": 0}


def test_evidence_config_from_env(monkeypatch):
    monkeypatch.setenv("VISION_EVIDENCE_BUCKET", "custom-bucket")
    monkeypatch.setenv("VISION_EVIDENCE_PURGE_DAYS", "7")
    monkeypatch.setenv("VISION_EVIDENCE_CLIP_SECONDS", "10")
    monkeypatch.setenv("TWITCH_CLIENT_ID", "cid")
    monkeypatch.setenv("TWITCH_CLIENT_SECRET", "csecret")
    cfg = EvidenceConfig.from_env()
    assert cfg.bucket == "custom-bucket" and cfg.purge_days == 7 and cfg.clip_seconds == 10.0
    assert cfg.twitch_client_id == "cid" and cfg.twitch_client_secret == "csecret"
    monkeypatch.setenv("VISION_EVIDENCE_PURGE_DAYS", "not-a-number")
    assert EvidenceConfig.from_env().purge_days == 7
