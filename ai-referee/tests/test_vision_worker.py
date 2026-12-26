"""Module B/C worker tests — sessions, 60 FPS rewind burst, persistence, EventSub API."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import cv2
import httpx
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from vision_engine import BBox, OcrBlock, ROI, YoloV8Detector  # noqa: E402
from vision_templates import TIEBREAKER_DAMAGE, TemplateLoader, TemplateNotFound, bundled_template_rows  # noqa: E402
from vision_worker import (  # noqa: E402
    CreateSessionRequest,
    MatchScope,
    NullVisionRepository,
    SessionParams,
    SupabaseVisionRepository,
    VisionConfig,
    VisionRepositoryError,
    VisionWorkerHub,
    get_vision_hub,
    router as vision_router,
    verify_eventsub_signature,
)

H2H_ID = "aaaaaaa1-0000-4000-8000-000000000001"
H2H_ID_2 = "aaaaaaa2-0000-4000-8000-000000000002"
H2H_ID_3 = "aaaaaaa3-0000-4000-8000-000000000003"
T_ID = "t_vision_test"
TM_ID = "bracket-r1-m1"
SECRET = "s3cret-eventsub-secret"


# ---------------------------------------------------------------------------
# Fakes + helpers
# ---------------------------------------------------------------------------
class FakeVisionOcr:
    def __init__(self, responses: dict[str, object] | None = None) -> None:
        self.responses = dict(responses or {})
        self.calls: list[str | None] = []

    def read(self, image_bgr, roi_id=None):
        self.calls.append(roi_id)
        value = self.responses.get(roi_id)
        if callable(value):
            return list(value(image_bgr))
        return list(value or [])


class FakeRepository:
    configured = True

    def __init__(self, templates: dict[str, list[dict]] | None = None) -> None:
        self.telemetry: list[dict] = []
        self.signals: list[dict] = []
        self.states: list[dict] = []
        self.templates = templates or {}
        # Part 3 settlement / evidence hooks
        self.settlements: list[dict] = []
        self.watch_syncs: list[dict] = []
        self.finalizes: list[dict] = []
        self.blind_opens: list[dict] = []
        self.rearmed: list[tuple] = []
        self.expired_calls = 0
        self.evidence: list[dict] = []
        self.purged: list[tuple] = []
        self.replay_rows: list[dict] = []
        self._settlement_seq = 0
        self._evidence_seq = 0

    def _settlement_for_scope(self, scope_key: str, payload: dict | None = None) -> dict:
        for row in self.settlements:
            if row["scope_key"] == scope_key:
                return row
        self._settlement_seq += 1
        payload = payload or {}
        row = {
            "settlement_id": f"st-{self._settlement_seq}",
            "scope_key": scope_key,
            "status": "PRE_MATCH",
            "round_no": 0,
            "overtime_round": 0,
            "primary_metric": payload.get("primary_metric"),
            "primary_label": payload.get("primary_label"),
            "tie_breaker_kind": payload.get("tie_breaker_kind"),
            "match_type": payload.get("match_type"),
            "payload": dict(payload),
            "finalized": set(),
        }
        self.settlements.append(row)
        return row

    def open_settlement(self, payload: dict):
        if payload.get("h2h_match_id"):
            scope_key = f"h2h:{payload['h2h_match_id']}"
        else:
            scope_key = f"tour:{payload.get('tournament_id')}:{payload.get('tournament_match_id')}"
        row = self._settlement_for_scope(scope_key, payload)
        return {k: v for k, v in row.items() if k not in {"finalized", "payload"}}

    def sync_watch_live(self, settlement_id: str, player_slot: str, **kwargs):
        self.watch_syncs.append({"settlement_id": settlement_id, "player_slot": player_slot, **kwargs})
        for row in self.settlements:
            if row["settlement_id"] == settlement_id:
                if row["status"] == "PRE_MATCH":
                    row["status"] = "LIVE"
                return {"settlement_id": settlement_id, "status": row["status"], "sync_latency_sec": kwargs.get("latency", 0)}
        return {"settlement_id": settlement_id, "status": "LIVE"}

    def finalize_player(self, settlement_id: str, player_slot: str, **kwargs):
        self.finalizes.append({"settlement_id": settlement_id, "player_slot": player_slot, **kwargs})
        for row in self.settlements:
            if row["settlement_id"] == settlement_id:
                row["finalized"].add(player_slot)
                if {"player1", "player2"} <= row["finalized"]:
                    row["status"] = "BLIND_SUBMISSION"
                elif row["status"] == "PRE_MATCH":
                    row["status"] = "LIVE"
                return {
                    "settlement_id": settlement_id,
                    "status": row["status"],
                    "round_no": row.get("round_no", 0),
                    "player_1_finalized": "player1" in row["finalized"],
                    "player_2_finalized": "player2" in row["finalized"],
                    "ai_confidence": 0.95 if row["status"] == "BLIND_SUBMISSION" else None,
                }
        return {"settlement_id": settlement_id, "status": "LIVE"}

    def open_blind_submission(self, settlement_id: str, player_slot: str, trigger: str | None = None):
        self.blind_opens.append({"settlement_id": settlement_id, "player_slot": player_slot, "trigger": trigger})
        for row in self.settlements:
            if row["settlement_id"] == settlement_id:
                row["status"] = "BLIND_SUBMISSION"
                return {
                    "settlement_id": settlement_id,
                    "status": row["status"],
                    "opened": True,
                    "player_1_finalized": "player1" in row["finalized"],
                    "player_2_finalized": "player2" in row["finalized"],
                }
        return {"settlement_id": settlement_id, "status": "BLIND_SUBMISSION", "opened": False}

    def mark_replay_armed(self, settlement_id: str, note: str | None = None):
        self.rearmed.append((settlement_id, note))
        return {"settlement_id": settlement_id, "status": "OVERTIME_REPLAY", "armed_at": "2026-01-01T00:00:00+00:00"}

    def expire_blind_settlements(self):
        self.expired_calls += 1
        return {"processed": 0, "completed": 0, "disputed": 0, "advanced": 0}

    def fetch_replay_settlements(self) -> list[dict]:
        return [dict(row) for row in self.replay_rows]

    def insert_evidence(self, row: dict):
        self._evidence_seq += 1
        saved = {"id": f"ev-{self._evidence_seq}", **dict(row)}
        self.evidence.append(saved)
        return [saved]

    def fetch_purgeable_evidence(self, now_iso: str) -> list[dict]:
        return [dict(e) for e in self.evidence if e.get("purge_after") and not e.get("purged_at")]

    def mark_evidence_purged(self, artifact_id: str, now_iso: str, note: str | None = None):
        self.purged.append((artifact_id, now_iso, note))
        for row in self.evidence:
            if row.get("id") == artifact_id:
                row["purged_at"] = now_iso
        return None

    def insert_telemetry(self, row: dict):
        self.telemetry.append(dict(row))
        return None

    def insert_signal(self, row: dict):
        self.signals.append(dict(row))
        return [dict(row)]

    def upsert_integrity_state(self, row: dict):
        self.states.append(dict(row))
        return [dict(row)]

    def fetch_active_rows(self, game_id: str) -> list[dict]:
        return [dict(row) for row in self.templates.get(game_id, [])]

    def states_for(self, scope_key: str) -> list[dict]:
        return [row for row in self.states if row.get("scope_key") == scope_key]


def make_config(**overrides) -> VisionConfig:
    base = dict(
        normal_fps=3.0,
        ring_fps=60.0,
        ring_seconds=15.0,
        rewind_seconds=2.0,
        burst_cooldown_seconds=1.0,
        offline_threshold_seconds=15.0,
        voting_window_size=10,
        voting_required=7,
        jpeg_quality=85,
        eventsub_secret=SECRET,
        eventsub_max_age_seconds=600.0,
    )
    base.update(overrides)
    return VisionConfig(**base)


def make_hub(*, ocr=None, repo=None, config=None, detector=None, clock=time.time) -> VisionWorkerHub:
    fake_ocr = ocr if ocr is not None else FakeVisionOcr()
    return VisionWorkerHub(
        config=config or make_config(),
        repository=repo if repo is not None else FakeRepository(),
        detector=detector,
        ocr_factory=lambda: fake_ocr,
        clock=clock,
    )


def h2h_params(game_id: str = "pubg", **overrides) -> SessionParams:
    base = dict(
        game_id=game_id,
        scope=MatchScope(h2h_match_id=H2H_ID),
        player_slot="player1",
        gamertag="NovaClutch",
        twitch_login="novaclutch",
        twitch_user_id="1001",
        team_size=4,
        auto_capture=False,
    )
    base.update(overrides)
    return SessionParams(**base)


def tournament_params(game_id: str = "pubg", **overrides) -> SessionParams:
    base = dict(
        game_id=game_id,
        scope=MatchScope(tournament_id=T_ID, tournament_match_id=TM_ID),
        player_slot="player2",
        gamertag="SolsticeGG",
        twitch_login="solsticegg",
        twitch_user_id="2002",
        team_size=2,
        auto_capture=False,
    )
    base.update(overrides)
    return SessionParams(**base)


def dark_frame(width: int = 160, height: int = 90) -> np.ndarray:
    return np.zeros((height, width, 3), dtype=np.uint8)


def checker_frame(width: int = 160, height: int = 90) -> np.ndarray:
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    yy, xx = np.indices((height, width))
    frame[((xx // 4 + yy // 4) % 2) == 0] = 255
    return frame


def roi_block(region, text: str, x: float, y: float, *, w: float = 0.05, h: float = 0.035, conf: float = 0.97) -> OcrBlock:
    roi = ROI.from_dict(region)
    x1, x2 = x - w / 2.0, x + w / 2.0
    y1, y2 = y - h / 2.0, y + h / 2.0
    return OcrBlock(
        text=text,
        confidence=conf,
        bbox=BBox((x1 - roi.x) / roi.w, (y1 - roi.y) / roi.h, (x2 - roi.x) / roi.w, (y2 - roi.y) / roi.h),
    )


def table_blocks(region, gamertag: str, values: dict[str, object], *, y: float = 0.30,
                 other: tuple[str, dict[str, object], float] | None = None) -> list[OcrBlock]:
    columns = {column["field"]: column for column in region["columns"]}
    blocks = [roi_block(region, gamertag, 0.17, y, w=0.16, h=0.035)]
    for field_name, text in values.items():
        blocks.append(roi_block(region, str(text), float(columns[field_name]["x_pct"]) / 100.0, y))
    if other is not None:
        name, other_values, other_y = other
        blocks.append(roi_block(region, name, 0.17, other_y, w=0.16, h=0.035))
        for field_name, text in other_values.items():
            blocks.append(roi_block(region, str(text), float(columns[field_name]["x_pct"]) / 100.0, other_y))
    return blocks


def banner(text: str) -> list[OcrBlock]:
    return [OcrBlock(text, 0.99, BBox(0.1, 0.1, 0.8, 0.3))]


def set_responses(ocr: FakeVisionOcr, responses: dict[str, object]) -> None:
    ocr.responses.clear()
    ocr.responses.update(responses)


def b64_frame(width: int = 64, height: int = 36) -> str:
    ok, buffer = cv2.imencode(".jpg", np.zeros((height, width, 3), dtype=np.uint8))
    assert ok
    return base64.b64encode(buffer.tobytes()).decode("ascii")


def iso_now(offset_seconds: float = 0.0) -> str:
    moment = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return moment.isoformat().replace("+00:00", "Z")


def sign_eventsub(secret: str, message_id: str, timestamp: str, body: bytes) -> str:
    digest = hmac.new(secret.encode(), (message_id + timestamp).encode() + body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


# ---------------------------------------------------------------------------
# Hub: scopes, template sources, health
# ---------------------------------------------------------------------------
def test_hub_sessions_bind_h2h_and_bracket_tournament_scopes():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    s1 = hub.create_session(h2h_params("warzone"))
    snap = s1.snapshot()
    assert snap["scope_key"] == f"h2h:{H2H_ID}:player1"
    assert snap["scope"] == {"h2h_match_id": H2H_ID, "tournament_match_id": None, "tournament_id": None}
    assert snap["game_id"] == "warzone" and snap["template_source"] == "bundled"
    assert snap["game_state"] == "WAITING" and snap["counters"]["frames_ingested"] == 0
    assert snap["state"]["voting"] == {"window_size": 10, "required": 7}
    assert snap["state"]["review_state"] == "NONE" and snap["tiebreaker"] is None

    s2 = hub.create_session(tournament_params("pubg"))
    snap2 = s2.snapshot()
    assert snap2["scope_key"] == f"tour:{T_ID}:{TM_ID}:player2"
    assert snap2["scope"] == {"h2h_match_id": None, "tournament_match_id": TM_ID, "tournament_id": T_ID}
    assert snap2["tiebreaker"]["rule"] == TIEBREAKER_DAMAGE
    assert snap2["team_size"] == 2 and snap2["player_slot"] == "player2"

    # Database template rows take precedence when the repository returns them.
    db_repo = FakeRepository(templates={"warzone": bundled_template_rows("warzone")})
    db_session = make_hub(repo=db_repo).create_session(h2h_params("warzone"))
    assert db_session.snapshot()["template_source"] == "database"

    health = hub.health()
    assert health["service"] == "ai-vision-worker"
    assert health["active_sessions"] == 2
    assert health["persistence"] == {"configured": True, "repository": "FakeRepository"}
    assert health["ocr_backend"] == "paddleocr"
    assert health["config"]["voting"] == "7/10"
    assert health["config"]["eventsub_secret_configured"] is True

    # Scope validation mirrors the DB check constraint.
    with pytest.raises(ValueError):
        hub.create_session(h2h_params(scope=MatchScope()))
    with pytest.raises(ValueError):
        hub.create_session(h2h_params(scope=MatchScope(h2h_match_id=H2H_ID, tournament_id=T_ID, tournament_match_id=TM_ID)))
    with pytest.raises(ValueError):
        hub.create_session(h2h_params(scope=MatchScope(tournament_match_id=TM_ID)))
    with pytest.raises(ValueError):
        hub.create_session(h2h_params(scope=MatchScope(tournament_id=T_ID)))
    with pytest.raises(TemplateNotFound):
        hub.create_session(h2h_params("unknown-game"))

    assert len(hub.list_sessions()) == 2
    stopped = hub.stop_session(s1.session_id)
    assert stopped is not None and stopped["session"]["closed"] is True
    assert hub.get_session(s1.session_id) is None
    assert hub.stop_session(s1.session_id) is None


def test_sampler_config_is_clamped_to_2_5_fps():
    high = make_hub(config=make_config(normal_fps=30.0)).create_session(h2h_params("r6siege"))
    low = make_hub(config=make_config(normal_fps=0.1)).create_session(h2h_params("r6siege"))
    assert high.sampler.normal_fps == 5.0
    assert low.sampler.normal_fps == 2.0
    assert high.ring.capacity == 900 and high.sampler.rewind_seconds == 2.0


# ---------------------------------------------------------------------------
# Adaptive sampling + 60 FPS rewind burst
# ---------------------------------------------------------------------------
class StripedScoreboardOcr:
    """Returns scoreboard text only when the preprocessed crop has checker contrast."""

    def __init__(self, profile) -> None:
        self.profile = profile
        self.calls: list[str | None] = []

    def read(self, image_bgr, roi_id=None):
        self.calls.append(roi_id)
        mean = float(image_bgr.mean())
        striped = 40.0 < mean < 220.0
        if roi_id and roi_id.startswith("banner:"):
            return []
        if not striped:
            return []
        if roi_id == "probe:scoreboard":
            return [OcrBlock("SCOREBOARD", 0.99, BBox(0.1, 0.1, 0.6, 0.5))]
        if roi_id == "scoreboard":
            region = self.profile.scoreboard_regions[0]
            return table_blocks(region, "[VNT] NovaClutch", {"kills": "5", "deaths": "2", "assists": "1"})
        return []


def test_adaptive_sampling_normal_fps_and_2s_rewind_inspects_60fps_burst():
    profile = TemplateLoader().load("r6siege").profile
    ocr = StripedScoreboardOcr(profile)
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo, config=make_config(normal_fps=3.0, rewind_seconds=2.0))
    session = hub.create_session(h2h_params("r6siege", team_size=1))
    dark = dark_frame()
    striped = checker_frame()

    # 10 seconds at 60 FPS.  The scoreboard is only visible for the last 0.25 s
    # (15 frames at 60 FPS) plus the trigger frame, so normal 3 FPS sampling
    # alone would never collect the 7/10 votes.  The 2 s rewind burst must.
    for index in range(601):
        timestamp = index / 60.0
        frame = striped if index >= 585 else dark
        session.ingest_frame(frame, timestamp)

    snap = session.snapshot()
    counters = snap["counters"]
    assert counters["frames_ingested"] == 601
    assert 29 <= counters["normal_samples"] <= 32  # ~3 samples per second
    assert counters["bursts"] == 1
    assert session.last_burst_kind == "scoreboard"
    assert counters["burst_frames"] == 121  # 2.0 s × 60 FPS + endpoint frame
    assert counters["updates_emitted"] == 3
    assert snap["game_state"] == "ACTIVE"
    assert snap["stats"] == {"kills": 5, "deaths": 2, "assists": 1}
    updates = [(u["scope"], u["field"], u["value"]) for u in snap["recent_updates"]]
    assert updates == [("live", "kills", 5), ("live", "deaths", 2), ("live", "assists", 1)]

    telemetry = repo.telemetry
    assert len(telemetry) == 3
    kills_row = [row for row in telemetry if row["detail"] == "kills=5"][0]
    assert kills_row["kind"] == "ocr" and kills_row["source"] == "hud_ocr"
    assert kills_row["h2h_match_id"] == H2H_ID and kills_row["player_slot"] == "player1"
    assert kills_row["payload"] == {
        "game_id": "r6siege", "gamertag": "NovaClutch", "scope": "live", "field": "kills",
        "value": 5, "previous": None, "template_source": "bundled",
    }
    states = repo.states_for(snap["scope_key"])
    assert states and states[-1]["game_state"] == "ACTIVE"
    assert states[-1]["stats"] == {"kills": 5, "deaths": 2, "assists": 1}
    assert states[-1]["h2h_match_id"] == H2H_ID and states[-1]["tournament_id"] is None
    assert repo.signals == []


# ---------------------------------------------------------------------------
# PUBG full session flow (Module B + C together)
# ---------------------------------------------------------------------------
def test_pubg_flow_warmup_reset_spectator_freeze_summary_and_tiebreaker():
    pubg_profile = TemplateLoader().load("pubg").profile
    summary = pubg_profile.summary_regions[0]
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo, config=make_config())
    session = hub.create_session(h2h_params("pubg", team_size=4))
    frame = dark_frame()

    modes = {
        "warmup": {
            "banner:center_banner": banner("WARMUP"),
            "live_kills": [OcrBlock("3 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
            "live_alive": [OcrBlock("90 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        },
        "plane": {
            "banner:center_banner": banner("DEPLOYING"),
            "live_kills": [OcrBlock("0 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
            "live_alive": [OcrBlock("95 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        },
        "live1": {
            "live_kills": [OcrBlock("1 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
            "live_alive": [OcrBlock("88 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        },
        "spectating": {
            "banner:center_banner": banner("YOU ARE SPECTATING"),
            "live_kills": [OcrBlock("9 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
            "live_alive": [OcrBlock("80 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        },
        "live2": {
            "live_kills": [OcrBlock("2 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
            "live_alive": [OcrBlock("88 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        },
        "end": {
            "banner:center_banner": banner("BETTER LUCK NEXT TIME"),
            "summary": table_blocks(
                summary, "[VNT] NovaClutch",
                {"placement": "#3", "kills": "4", "assists": "1", "damage": "1,245"},
                other=("OtherPlayer", {"placement": "#1", "kills": "12", "assists": "4", "damage": "2800"}, 0.40),
            ),
            "live_kills": [],
            "live_alive": [],
        },
    }

    def mode_for(t: float) -> str:
        if t < 1.0:
            return "warmup"
        if t < 2.0:
            return "plane"
        if t < 6.2:
            return "live1"
        if t < 7.2:
            return "spectating"
        if t < 10.6:
            return "live2"
        return "end"

    current = None
    for index in range(0, 691):  # 11.5 s at 60 FPS
        timestamp = index / 60.0
        mode = mode_for(timestamp)
        if mode != current:
            current = mode
            set_responses(ocr, modes[mode])
        session.ingest_frame(frame, timestamp)

    snap = session.snapshot()
    counters = snap["counters"]
    state = snap["state"]
    assert snap["game_state"] == "FINAL"
    assert snap["review_state"] == "NONE"
    assert state["spectator_frozen"] is False
    assert counters["bursts"] == 1 and session.last_burst_kind == "end"
    assert counters["burst_frames"] == 121
    assert counters["summary_updates"] == 4
    assert counters["signals_raised"] == 0
    assert repo.signals == []
    assert state["warmup_reset_used"] is True
    assert len(state["authorized_resets"]) == 1
    reset = state["authorized_resets"][0]
    assert reset["from"] == "WARMUP" and reset["to"] == "PLANE_INFIL"
    assert reset["authorized"] is True and reset["reason"] == "WARMUP -> PLANE_INFIL"

    # Live votes: warmup 3 kills and spectator teammate 9 kills never emitted.
    seq = [(u["scope"], u["field"], u["value"]) for u in snap["recent_updates"]]
    live_kills = [u["value"] for u in snap["recent_updates"] if u["scope"] == "live" and u["field"] == "kills"]
    assert live_kills == [1, 2], seq
    assert ("live", "kills", 3) not in seq and ("live", "kills", 9) not in seq
    summary_updates = [u for u in snap["recent_updates"] if u["scope"] == "summary"]
    assert {u["field"]: u["value"] for u in summary_updates} == {
        "placement": 3, "kills": 4, "assists": 1, "damage": 1245,
    }
    assert all(u["at_iso"] for u in snap["recent_updates"])

    final = snap["final_result"]
    assert final is not None
    assert final["outcome"] == "defeat"
    assert final["summary_complete"] is True
    assert final["stats"] == {"alive": 88, "kills": 4, "placement": 3, "assists": 1, "damage": 1245}
    assert final["live_stats"]["kills"] == 2
    assert final["live_stats"]["alive"] == 88
    assert final["warmup_reset_used"] is True
    tie = final["tiebreaker"]
    assert tie["rule"] == TIEBREAKER_DAMAGE and tie["metric"] == "damage"
    assert tie["ai_total_damage_dealt"] == 1245
    assert tie["blind_submission_required"] is True
    assert tie["verify_against"] == "ai_total_damage_dealt"

    # Persistence: telemetry rows for every emitted update (live + summary).
    assert len(repo.telemetry) == counters["updates_emitted"]
    live_row = [row for row in repo.telemetry if row["detail"] == "kills=2"][0]
    assert live_row["kind"] == "ocr" and live_row["source"] == "hud_ocr"
    assert live_row["h2h_match_id"] == H2H_ID and live_row["player_slot"] == "player1"
    summary_row = [row for row in repo.telemetry if row["detail"] == "kills=4"][0]
    assert summary_row["kind"] == "scoreboard" and summary_row["source"] == "ai_referee"
    assert summary_row["payload"]["scope"] == "summary"
    assert not any(row["detail"] in {"kills=3", "kills=9"} for row in repo.telemetry)
    assert repo.telemetry[-4:] and all(row["recorded_at"] for row in repo.telemetry)

    # Persistence: match_integrity_states history shows every phase and the freeze.
    rows = repo.states_for(snap["scope_key"])
    seen_states = [row["game_state"] for row in rows]
    for expected in ("WARMUP", "PLANE_INFIL", "ACTIVE", "SPECTATING", "FINAL"):
        assert expected in seen_states, seen_states
    froze = [row for row in rows if row["game_state"] == "SPECTATING"]
    assert froze and froze[0]["spectator_frozen"] is True
    last = rows[-1]
    assert last["game_state"] == "FINAL" and last["review_state"] == "NONE"
    assert last["early_forfeit"] is False and last["spectator_frozen"] is False
    assert last["stats"]["kills"] == 4 and last["stats"]["damage"] == 1245
    assert last["final_result"]["tiebreaker"]["rule"] == TIEBREAKER_DAMAGE
    assert last["h2h_match_id"] == H2H_ID and last["tournament_id"] is None
    assert last["twitch_login"] == "novaclutch" and last["game_id"] == "pubg"
    assert last["final_result"]["finalized_at_iso"]
    # Once FINAL, the lingering end screen does not trigger more bursts.
    assert session.bursts == 1
    # End-screen detection opened Timer #2 immediately and only once.
    assert len(repo.blind_opens) == 1
    assert repo.blind_opens[0]["trigger"] == "end_of_match_screen"
    assert repo.blind_opens[0]["player_slot"] == "player1"
    assert session.settlement.get("status") == "BLIND_SUBMISSION"
    assert repo.finalizes and all(r["status"] == "BLIND_SUBMISSION" for r in repo.settlements)


# ---------------------------------------------------------------------------
# Early forfeit + stream.offline > 15 s through the hub (H2H + tournament)
# ---------------------------------------------------------------------------
def test_early_forfeit_signal_and_state_persisted_for_h2h_session():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("bo6", team_size=1))
    frame = dark_frame()
    session.ingest_frame(frame, 0.0)
    assert session.snapshot()["game_state"] == "ACTIVE"

    set_responses(ocr, {"banner:center_banner": banner("RETURN TO LOBBY")})
    events = session.ingest_frame(frame, 1.0)
    kinds = [e["type"] for e in events]
    assert "state_change" in kinds and "anti_cheat_signal" in kinds
    snap = session.snapshot()
    assert snap["game_state"] == "EARLY_FORFEIT"
    assert snap["review_state"] == "EARLY_FORFEIT_REVIEW"
    assert snap["state"]["early_forfeit"] is True

    assert len(repo.signals) == 1
    signal = repo.signals[0]
    assert signal["signal_type"] == "early_forfeit" and signal["severity"] == "high"
    assert signal["source"] == "ai_referee" and signal["status"] == "open"
    assert signal["h2h_match_id"] == H2H_ID and signal["tournament_match_id"] is None
    assert signal["player_slot"] == "player1"
    assert signal["evidence"]["to_screen"] == "lobby" and signal["evidence"]["end_screen_seen"] is False
    assert signal["observed_at"]
    rows = repo.states_for(snap["scope_key"])
    assert rows[-1]["game_state"] == "EARLY_FORFEIT"
    assert rows[-1]["review_state"] == "EARLY_FORFEIT_REVIEW"
    assert rows[-1]["early_forfeit"] is True


def test_stream_offline_over_15s_alerts_and_marks_tournament_match_interrupted_review():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(tournament_params("warzone"))
    frame = dark_frame()
    session.ingest_frame(frame, 100.0)
    assert session.snapshot()["game_state"] == "ACTIVE"

    result = hub.handle_eventsub_notification(
        "stream.offline", {"broadcaster_user_login": "SolsticeGG", "broadcaster_user_id": "2002"}, now=1000.0
    )
    assert result["session_ids"] == [session.session_id]
    assert repo.signals == []  # not yet: the 15 s threshold has not passed
    snap = session.snapshot()
    assert snap["review_state"] == "NONE" and snap["offline_since"] is not None
    assert repo.states_for(snap["scope_key"])[-1]["stream_offline_since"] is not None

    assert hub.check_session_disconnect(session.session_id, now=1014.9) == []
    assert hub.check_session_disconnect(session.session_id, now=1015.0) == []
    assert repo.signals == []
    events = hub.check_session_disconnect(session.session_id, now=1015.1)
    assert any(e["type"] == "anti_cheat_signal" and e["signal_type"] == "stream_interrupted" for e in events)

    snap = session.snapshot()
    assert snap["review_state"] == "INTERRUPTED_REVIEW"
    assert snap["game_state"] == "ACTIVE"
    assert snap["offline_since"] is None
    signal = repo.signals[-1]
    assert signal["signal_type"] == "stream_interrupted" and signal["severity"] == "critical"
    assert signal["source"] == "twitch_helix"
    assert signal["tournament_id"] == T_ID and signal["tournament_match_id"] == TM_ID
    assert signal["h2h_match_id"] is None and signal["player_slot"] == "player2"
    assert signal["evidence"]["review_state"] == "INTERRUPTED_REVIEW"
    assert signal["evidence"]["game_state"] == "ACTIVE"
    assert 15.0 < signal["evidence"]["offline_seconds"] < 15.2
    assert "INTERRUPTED_REVIEW" in signal["detail"]
    rows = repo.states_for(snap["scope_key"])
    assert rows[-1]["review_state"] == "INTERRUPTED_REVIEW"
    assert rows[-1]["game_state"] == "ACTIVE"
    assert rows[-1]["scope_key"] == f"tour:{T_ID}:{TM_ID}:player2"
    assert rows[-1]["offline_seconds"] > 15.0

    # No duplicate alert afterwards.
    count = len(repo.signals)
    assert hub.check_session_disconnect(session.session_id, now=1200.0) == []
    assert len(repo.signals) == count


def test_stream_online_after_long_drop_marks_review_and_waiting_session_is_ignored():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    frame = dark_frame()

    late = hub.create_session(h2h_params("fortnite", scope=MatchScope(h2h_match_id=H2H_ID_2), twitch_login="latechannel", twitch_user_id="3003", player_slot="player1"))
    late.ingest_frame(frame, 0.0)
    hub.handle_eventsub_notification(
        "stream.offline", {"broadcaster_user_login": "latechannel", "broadcaster_user_id": "3003"}, now=5000.0
    )
    online = hub.handle_eventsub_notification(
        "stream.online", {"broadcaster_user_login": "latechannel", "broadcaster_user_id": "3003"}, now=5021.0
    )
    assert online["session_ids"] == [late.session_id]
    handled_events = online["handled"][0]["events"]
    assert any(e["type"] == "anti_cheat_signal" and e["signal_type"] == "stream_interrupted" for e in handled_events)
    assert late.snapshot()["review_state"] == "INTERRUPTED_REVIEW"
    assert repo.signals[-1]["signal_type"] == "stream_interrupted"
    assert hub.check_session_disconnect(late.session_id, now=5100.0) == []
    assert len([s for s in repo.signals if s["signal_type"] == "stream_interrupted"]) == 1

    # A stream that drops before gameplay started (WAITING) is not mid-match.
    waiting = hub.create_session(h2h_params("apex", scope=MatchScope(h2h_match_id=H2H_ID_3), twitch_login="waitingchannel", twitch_user_id="4004", player_slot="player1"))
    hub.handle_eventsub_notification(
        "stream.offline", {"broadcaster_user_login": "waitingchannel", "broadcaster_user_id": "4004"}, now=6000.0
    )
    assert hub.check_session_disconnect(waiting.session_id, now=7000.0) == []
    assert waiting.snapshot()["review_state"] == "NONE"
    assert len([s for s in repo.signals if s["signal_type"] == "stream_interrupted"]) == 1

    # Unknown broadcaster -> no sessions handled.
    unknown = hub.handle_eventsub_notification("stream.offline", {"broadcaster_user_login": "nobody"}, now=8000.0)
    assert unknown["handled"] == [] and unknown["session_ids"] == []


# ---------------------------------------------------------------------------
# Sports scorebug session (voting + FINAL banner + outcome from points)
# ---------------------------------------------------------------------------
def test_sports_scorebug_session_votes_live_points_then_final_banner():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("madden27", team_size=1, player_side="left"))
    frame = dark_frame()
    modes = {
        "live1": {
            "scorebug:left_score": [OcrBlock("14", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("7", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:clock": [OcrBlock("2:05", 0.97, BBox(0.1, 0.1, 0.6, 0.6))],
        },
        "live2": {
            "scorebug:left_score": [OcrBlock("21", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("7", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:clock": [OcrBlock("0:30", 0.97, BBox(0.1, 0.1, 0.6, 0.6))],
        },
        "final": {
            "scorebug:left_score": [OcrBlock("21", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("10", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:clock": [OcrBlock("FINAL", 0.97, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:final_banner": [OcrBlock("FINAL", 0.98, BBox(0.1, 0.1, 0.8, 0.6))],
        },
    }
    current = None
    for index in range(601):
        timestamp = index / 60.0
        mode = "live1" if timestamp < 4.0 else ("live2" if timestamp < 8.0 else "final")
        if mode != current:
            current = mode
            set_responses(ocr, modes[mode])
        session.ingest_frame(frame, timestamp)

    snap = session.snapshot()
    assert snap["game_state"] == "FINAL"
    assert snap["counters"]["bursts"] == 1 and session.last_burst_kind == "end"
    assert snap["counters"]["burst_frames"] == 121
    assert snap["counters"]["summary_updates"] == 2
    live_updates = [u for u in snap["recent_updates"] if u["scope"] == "live"]
    by_field: dict[str, list] = {}
    for update in live_updates:
        by_field.setdefault(update["field"], []).append(update["value"])
    assert by_field["points"] == [14, 21]
    assert by_field["opponent_points"] == [7]
    assert by_field["clock"] == ["2:05", "0:30"]
    final = snap["final_result"]
    assert final["outcome"] == "victory"
    assert final["stats"]["points"] == 21 and final["stats"]["opponent_points"] == 10
    assert final["stats"]["clock"] == "0:30"
    assert final["tiebreaker"] is None
    summary_rows = [row for row in repo.telemetry if row["payload"].get("scope") == "summary"]
    assert {row["detail"] for row in summary_rows} == {"points=21", "opponent_points=10"}
    assert all(row["kind"] == "scoreboard" and row["source"] == "ai_referee" for row in summary_rows)
    assert repo.states_for(snap["scope_key"])[-1]["game_state"] == "FINAL"


# ---------------------------------------------------------------------------
# Supabase REST repository
# ---------------------------------------------------------------------------
def test_supabase_repository_rest_calls_headers_and_errors():
    calls: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        if request.url.path == "/rest/v1/match_telemetry":
            return httpx.Response(201)
        if request.url.path == "/rest/v1/anti_cheat_signals":
            return httpx.Response(201, json=[{"id": "sig1"}])
        if request.url.path == "/rest/v1/match_integrity_states":
            return httpx.Response(201, json=[{"scope_key": "h2h:x:player1"}])
        if request.url.path == "/rest/v1/game_ocr_templates":
            return httpx.Response(200, json=[{"game_id": "warzone", "name": "x", "hud_type": "other", "regions": [], "preprocessing": {}, "is_active": True}])
        return httpx.Response(404, text="not found")

    repo = SupabaseVisionRepository(
        "https://demo.supabase.co", "service-role-key", transport=httpx.MockTransport(handler)
    )
    assert repo.configured is True
    assert repo.insert_telemetry({"kind": "ocr"}) is None
    assert repo.insert_signal({"signal_type": "early_forfeit"}) == [{"id": "sig1"}]
    assert repo.upsert_integrity_state({"scope_key": "h2h:x:player1"}) == [{"scope_key": "h2h:x:player1"}]
    rows = repo.fetch_active_rows("warzone")
    assert rows[0]["game_id"] == "warzone"

    for request in calls:
        assert request.headers["apikey"] == "service-role-key"
        assert request.headers["authorization"] == "Bearer service-role-key"
        assert request.headers["content-type"] == "application/json"
    telemetry_req = [r for r in calls if r.url.path == "/rest/v1/match_telemetry"][0]
    assert telemetry_req.method == "POST" and telemetry_req.headers["prefer"] == "return=minimal"
    signal_req = [r for r in calls if r.url.path == "/rest/v1/anti_cheat_signals"][0]
    assert signal_req.headers["prefer"] == "return=representation"
    upsert_req = [r for r in calls if r.url.path == "/rest/v1/match_integrity_states"][0]
    assert upsert_req.url.params["on_conflict"] == "scope_key"
    assert "resolution=merge-duplicates" in upsert_req.headers["prefer"]
    get_req = [r for r in calls if r.url.path == "/rest/v1/game_ocr_templates"][0]
    assert get_req.method == "GET"
    assert get_req.url.params["game_id"] == "eq.warzone"
    assert get_req.url.params["is_active"] == "eq.true"

    failing = SupabaseVisionRepository(
        "https://demo.supabase.co", "k",
        transport=httpx.MockTransport(lambda request: httpx.Response(500, text="boom")),
    )
    with pytest.raises(VisionRepositoryError):
        failing.insert_signal({"signal_type": "early_forfeit"})
    with pytest.raises(ValueError):
        SupabaseVisionRepository("", "")


def test_null_repository_is_noop_and_worker_survives_repository_errors():
    config = make_config()
    hub = VisionWorkerHub(config=config, template_loader=TemplateLoader(), repository=NullVisionRepository(), ocr_factory=FakeVisionOcr)
    assert hub.health()["persistence"] == {"configured": False, "repository": "NullVisionRepository"}
    session = hub.create_session(h2h_params("apex"))
    session.ingest_frame(dark_frame(), 0.0)
    assert session.snapshot()["game_state"] == "ACTIVE"
    assert session.persist_errors == 0

    broken = FakeRepository()

    def explode(row):
        raise VisionRepositoryError("database down")

    broken.insert_telemetry = explode
    broken.upsert_integrity_state = explode
    hub2 = VisionWorkerHub(config=config, template_loader=TemplateLoader(), repository=broken, ocr_factory=FakeVisionOcr)
    s2 = hub2.create_session(h2h_params("r6siege"))
    s2.ingest_frame(dark_frame(), 0.0)
    assert s2.snapshot()["game_state"] == "ACTIVE"
    assert s2.persist_errors >= 1
    assert s2.snapshot()["counters"]["persist_errors"] == s2.persist_errors


# ---------------------------------------------------------------------------
# FastAPI routes + manual frame ingest
# ---------------------------------------------------------------------------
def build_app(hub: VisionWorkerHub) -> FastAPI:
    app = FastAPI()
    app.include_router(vision_router)
    app.dependency_overrides[get_vision_hub] = lambda: hub
    return app


def test_vision_router_sessions_frames_and_template_endpoints():
    repo = FakeRepository()
    ocr = FakeVisionOcr({
        "live_kills": [OcrBlock("2 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        "live_alive": [],
    })
    hub = make_hub(ocr=ocr, repo=repo)
    client = TestClient(build_app(hub))
    try:
        health = client.get("/vision/health")
        assert health.status_code == 200
        assert health.json()["service"] == "ai-vision-worker"
        assert health.json()["config"]["normal_fps"] == 3.0
        assert client.get("/vision/templates").json()["games"]

        tpl = client.get("/vision/templates/pubg")
        assert tpl.status_code == 200
        body = tpl.json()
        assert body["family"] == "pubg" and body["tiebreaker"]["rule"] == TIEBREAKER_DAMAGE
        assert body["source"] == "bundled" and body["template_rows"] == 3
        assert client.get("/vision/templates/not-a-game").status_code == 404

        payload = {
            "game_id": "pubg", "h2h_match_id": H2H_ID, "player_slot": "player1",
            "gamertag": "NovaClutch", "twitch_login": "@NovaClutch", "team_size": 2,
        }
        created = client.post("/vision/sessions", json=payload)
        assert created.status_code == 201
        snap = created.json()
        sid = snap["session_id"]
        assert snap["twitch_login"] == "novaclutch"
        assert snap["scope_key"] == f"h2h:{H2H_ID}:player1"
        assert snap["template_source"] == "bundled"

        # Scope validation errors.
        assert client.post("/vision/sessions", json={**payload, "tournament_id": T_ID, "tournament_match_id": TM_ID}).status_code == 422
        assert client.post("/vision/sessions", json={k: v for k, v in payload.items() if k != "h2h_match_id"}).status_code == 422
        assert client.post("/vision/sessions", json={**payload, "h2h_match_id": None, "tournament_match_id": TM_ID}).status_code == 422
        assert client.post("/vision/sessions", json={**payload, "h2h_match_id": "not-a-uuid"}).status_code == 422
        assert client.post("/vision/sessions", json={**payload, "game_id": "unknown-game"}).status_code == 404

        bracket = client.post("/vision/sessions", json={
            "game_id": "pubg", "tournament_id": T_ID, "tournament_match_id": TM_ID,
            "player_slot": "player2", "gamertag": "SolsticeGG", "twitch_login": "solsticegg", "team_size": 1,
        })
        assert bracket.status_code == 201
        assert bracket.json()["scope_key"] == f"tour:{T_ID}:{TM_ID}:player2"
        assert bracket.json()["tiebreaker"]["rule"] == TIEBREAKER_DAMAGE

        frame_b64 = b64_frame()
        first = client.post(f"/vision/sessions/{sid}/frames", json={"image_base64": frame_b64, "timestamp": 0.0})
        assert first.status_code == 200
        first_body = first.json()
        assert first_body["session"]["counters"]["frames_ingested"] == 1
        assert first_body["session"]["game_state"] == "ACTIVE"
        assert first_body["events"][0]["type"] == "state_change"

        emitted = None
        for step in range(1, 10):
            response = client.post(
                f"/vision/sessions/{sid}/frames",
                json={"image_base64": frame_b64, "timestamp": round(step * 0.34, 4)},
            )
            assert response.status_code == 200
            emitted = response.json()["events"]
        assert any(e["type"] == "score_update" and e["field"] == "kills" and e["value"] == 2 for e in emitted)

        got = client.get(f"/vision/sessions/{sid}")
        assert got.status_code == 200
        assert got.json()["stats"]["kills"] == 2
        assert len(client.get("/vision/sessions").json()["sessions"]) == 2
        assert client.get("/vision/sessions/nope").status_code == 404

        bad = client.post(f"/vision/sessions/{sid}/frames", json={"image_base64": "not-an-image!!"})
        assert bad.status_code == 422
        assert client.post("/vision/sessions/nope/frames", json={"image_base64": frame_b64}).status_code == 404

        deleted = client.delete(f"/vision/sessions/{sid}")
        assert deleted.status_code == 200 and deleted.json()["session"]["closed"] is True
        assert client.delete(f"/vision/sessions/{sid}").status_code == 404
    finally:
        client.close()


# ---------------------------------------------------------------------------
# Twitch EventSub webhook (signature, challenge, dedupe, offline watchdog)
# ---------------------------------------------------------------------------
def _post_eventsub(client: TestClient, body: dict, *, message_id: str, message_type: str,
                   timestamp: str | None = None, secret: str = SECRET, signature: str | None = None):
    raw = json.dumps(body).encode("utf-8")
    ts = timestamp or iso_now()
    sig = signature if signature is not None else sign_eventsub(secret, message_id, ts, raw)
    headers = {
        "Content-Type": "application/json",
        "Twitch-Eventsub-Message-Id": message_id,
        "Twitch-Eventsub-Message-Timestamp": ts,
        "Twitch-Eventsub-Message-Signature": sig,
        "Twitch-Eventsub-Message-Type": message_type,
    }
    return client.post("/vision/eventsub", content=raw, headers=headers)


def test_eventsub_webhook_verifies_signature_and_marks_interrupted_review_after_threshold():
    repo = FakeRepository()
    ocr = FakeVisionOcr()
    config = make_config(offline_threshold_seconds=0.05, eventsub_secret=SECRET)
    hub = make_hub(ocr=ocr, repo=repo, config=config)
    session = hub.create_session(h2h_params("warzone", twitch_login="novaclutch", twitch_user_id="1001"))
    hub.ingest_frame(session.session_id, dark_frame(), time.time())
    assert session.snapshot()["game_state"] == "ACTIVE"

    with TestClient(build_app(hub)) as client:
        # 1) Challenge verification echoes the challenge as plain text.
        challenge_body = {"challenge": "challenge-token-123", "subscription": {"type": "webhook_callback_verification"}}
        res = _post_eventsub(client, challenge_body, message_id="msg-challenge", message_type="webhook_callback_verification")
        assert res.status_code == 200 and res.text == "challenge-token-123"

        # 2) Bad signature -> 403.  Stale timestamp -> 403.
        bad = _post_eventsub(client, challenge_body, message_id="msg-bad", message_type="webhook_callback_verification", signature="sha256=deadbeef")
        assert bad.status_code == 403
        stale = _post_eventsub(client, challenge_body, message_id="msg-stale", message_type="webhook_callback_verification", timestamp=iso_now(-7200))
        assert stale.status_code == 403

        # 3) stream.offline notification is acknowledged, then the watchdog flags >15s (0.05s in test).
        offline_body = {
            "subscription": {"id": "sub-1", "type": "stream.offline", "status": "enabled"},
            "event": {"broadcaster_user_id": "1001", "broadcaster_user_login": "novaclutch", "broadcaster_user_name": "NovaClutch"},
        }
        ack = _post_eventsub(client, offline_body, message_id="msg-offline-1", message_type="notification")
        assert ack.status_code == 204
        assert session.snapshot()["offline_since"] is not None
        # Duplicate delivery (same message id) is ignored.
        dup = _post_eventsub(client, offline_body, message_id="msg-offline-1", message_type="notification")
        assert dup.status_code == 204
        assert session.snapshot()["counters"]["offline_events"] == 1

        deadline = time.time() + 3.0
        while time.time() < deadline and not repo.signals:
            time.sleep(0.02)
        assert repo.signals, "watchdog did not emit the stream_interrupted alert"
        signal = repo.signals[-1]
        assert signal["signal_type"] == "stream_interrupted"
        assert signal["severity"] == "critical" and signal["source"] == "twitch_helix"
        assert signal["h2h_match_id"] == H2H_ID and signal["player_slot"] == "player1"
        assert signal["evidence"]["review_state"] == "INTERRUPTED_REVIEW"
        assert signal["evidence"]["threshold_seconds"] == 0.05
        snap = session.snapshot()
        assert snap["review_state"] == "INTERRUPTED_REVIEW"
        rows = repo.states_for(snap["scope_key"])
        assert rows[-1]["review_state"] == "INTERRUPTED_REVIEW"

        # 4) stream.online notification is accepted; later offline duplicates do nothing.
        online_body = {
            "subscription": {"id": "sub-2", "type": "stream.online", "status": "enabled"},
            "event": {"broadcaster_user_id": "1001", "broadcaster_user_login": "novaclutch", "broadcaster_user_name": "NovaClutch"},
        }
        online = _post_eventsub(client, online_body, message_id="msg-online-1", message_type="notification")
        assert online.status_code == 204
        time.sleep(0.15)
        assert len([s for s in repo.signals if s["signal_type"] == "stream_interrupted"]) == 1
        assert verify_eventsub_signature(SECRET, "id", "ts", sign_eventsub(SECRET, "id", "ts", b"{}"), b"{}") is True
        assert verify_eventsub_signature(SECRET, "id", "ts", "sha256=bad", b"{}") is False
        assert verify_eventsub_signature(None, "id", "ts", "sha256=bad", b"{}") is False

        # 5) Missing secret -> 503 (fail closed).
        hub.config.eventsub_secret = None
        closed = _post_eventsub(client, offline_body, message_id="msg-offline-2", message_type="notification")
        assert closed.status_code == 503


def test_hub_builds_yolo_detector_from_config_when_model_is_set():
    config = make_config(yolo_model="/tmp/fake-hud-weights.pt", yolo_confidence=0.4)
    hub = VisionWorkerHub(config=config, repository=FakeRepository(), ocr_factory=lambda: FakeVisionOcr())
    assert isinstance(hub.detector, YoloV8Detector)
    assert hub.detector.model_path == "/tmp/fake-hud-weights.pt"
    assert hub.detector.confidence == pytest.approx(0.4)
    info = hub.health()["detector"]
    assert info["enabled"] is True and info["model"] == "/tmp/fake-hud-weights.pt"
    assert make_hub().detector is None


def test_cs2_session_uses_bundled_template_and_persists_integrity_state():
    repo = FakeRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    session = hub.create_session(h2h_params("counter_strike_2", twitch_login="novacs2", twitch_user_id="5555"))
    snap = session.snapshot()
    assert snap["game_id"] == "counter_strike_2" and snap["template_source"] == "bundled"
    hub.ingest_frame(session.session_id, dark_frame(), 0.0)
    rows = repo.states_for(snap["scope_key"])
    assert rows and rows[-1]["game_id"] == "counter_strike_2"
    assert rows[-1]["game_state"] == "ACTIVE"


def test_stream_online_after_waiting_drop_is_not_flagged():
    repo = FakeRepository()
    hub = make_hub(repo=repo, ocr=FakeVisionOcr())
    waiting = hub.create_session(
        h2h_params("warzone", scope=MatchScope(h2h_match_id=H2H_ID_2), twitch_login="waitonline", twitch_user_id="6006")
    )
    hub.handle_eventsub_notification(
        "stream.offline", {"broadcaster_user_login": "waitonline", "broadcaster_user_id": "6006"}, now=100.0
    )
    online = hub.handle_eventsub_notification(
        "stream.online", {"broadcaster_user_login": "waitonline", "broadcaster_user_id": "6006"}, now=140.0
    )
    assert online["handled"][0]["events"] == []
    snap = waiting.snapshot()
    assert snap["review_state"] == "NONE" and snap["offline_since"] is None
    assert repo.signals == []
