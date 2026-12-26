"""Part 3 worker integration tests — settlement open/live/finalize, re-arm, maintenance endpoints."""

from __future__ import annotations

import sys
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
    H2H_ID,
    T_ID,
    TM_ID,
    FakeRepository,
    FakeVisionOcr,
    b64_frame,
    banner,
    dark_frame,
    h2h_params,
    make_config,
    make_hub,
    set_responses,
    table_blocks,
    tournament_params,
)
from evidence_locker import EvidenceLocker  # noqa: E402
from vision_engine import BBox, OcrBlock  # noqa: E402
from vision_templates import TemplateLoader, TIEBREAKER_DAMAGE  # noqa: E402
from vision_worker import (  # noqa: E402
    MatchScope,
    NullVisionRepository,
    SessionParams,
    get_vision_hub,
    reset_vision_hub,
    router as vision_router,
    settlement_profile_for,
)


def test_settlement_profile_mapping_for_sports_battle_and_other_games():
    loader = TemplateLoader()
    madden = settlement_profile_for(loader.load("madden27").profile)
    assert madden == {"primary_metric": "points", "primary_label": "POINTS", "secondary_label": None, "tie_breaker_kind": "sports"}
    warzone = settlement_profile_for(loader.load("warzone").profile)
    assert warzone["tie_breaker_kind"] == "battle_damage" and warzone["primary_metric"] == "kills"
    assert warzone["primary_label"] == "KILLS" and warzone["secondary_label"] == "DAMAGE"
    for br_game in ("fortnite", "pubg"):
        prof = loader.load(br_game).profile
        assert prof.is_br is True
        assert settlement_profile_for(prof)["tie_breaker_kind"] == "battle_damage"
    r6 = settlement_profile_for(loader.load("r6siege").profile)
    assert r6["tie_breaker_kind"] == "none"
    assert r6["primary_metric"] in {"kills", "score", "points"}


def test_hub_session_opens_settlement_with_scope_game_and_player_slot():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    session = hub.create_session(h2h_params("warzone", player_slot="player2", gamertag="BravoGG", twitch_login="bravogg"))
    assert session.settlement_id == "st-1"
    opened = repo.settlements[0]["payload"]
    assert opened["match_type"] == "H2H" and opened["h2h_match_id"] == H2H_ID
    assert opened["game_id"] == "warzone" and opened["player_slot"] == "player2"
    assert opened["player_2_gamertag"] == "BravoGG" and opened["twitch_login_2"] == "bravogg"
    assert "player_1_gamertag" not in opened and "twitch_login_1" not in opened
    assert opened["primary_metric"] == "kills" and opened["tie_breaker_kind"] == "battle_damage"
    assert opened["metadata"]["session_id"] == session.session_id
    assert session.snapshot()["settlement_id"] == "st-1" and session.snapshot()["settlement_status"] == "PRE_MATCH"

    tour = hub.create_session(tournament_params("madden27"))
    opened_t = repo.settlements[1]["payload"]
    assert opened_t["match_type"] == "TOURNAMENT" and opened_t["tournament_id"] == T_ID
    assert opened_t["tournament_match_id"] == TM_ID and opened_t["tie_breaker_kind"] == "sports"
    assert opened_t["player_slot"] == "player2" and tour.settlement_id == "st-2"
    # Same scope + slot opens the same settlement (idempotent), other slot shares it.
    again = hub.create_session(h2h_params("warzone", player_slot="player2"))
    assert again.settlement_id == "st-1" and len(repo.settlements) == 2


def test_live_ocr_updates_push_to_watch_projection_with_latency_and_confidence():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("madden27", player_side="left", team_size=1))
    frame = dark_frame()
    set_responses(
        ocr,
        {
            "scorebug:left_score": [OcrBlock("14", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("7", 0.96, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:clock": [OcrBlock("2:05", 0.97, BBox(0.1, 0.1, 0.6, 0.6))],
        },
    )
    for index in range(0, 240):
        session.ingest_frame(frame, index / 60.0)
    syncs = [s for s in repo.watch_syncs if s["settlement_id"] == "st-1"]
    assert len(syncs) >= 1
    first = syncs[0]
    assert first["player_slot"] == "player1"
    assert first["confidence"] == 0.98 and first["latency"] >= 0.0 and first["is_live"] is True
    snap14 = [s for s in syncs if s["primary"] == 14.0]
    assert any(s["secondary"] == {"opponent_points": 7} for s in snap14)
    assert all(s["player_slot"] == "player1" for s in syncs)
    assert repo.settlements[0]["status"] == "LIVE"
    assert session.snapshot()["settlement_status"] == "LIVE"
    # New score value pushes again with updated secondary
    set_responses(
        ocr,
        {
            "scorebug:left_score": [OcrBlock("21", 0.97, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("10", 0.96, BBox(0.1, 0.1, 0.6, 0.6))],
        },
    )
    for index in range(240, 420):
        session.ingest_frame(frame, index / 60.0)
    assert any(s["primary"] == 21.0 for s in repo.watch_syncs)


def test_sports_session_finalize_sends_ai_reading_to_settlement():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("madden27", team_size=1, player_side="left"))
    frame = dark_frame()
    modes = {
        "live": {
            "scorebug:left_score": [OcrBlock("21", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("10", 0.96, BBox(0.1, 0.1, 0.6, 0.6))],
        },
        "final": {
            "scorebug:left_score": [OcrBlock("21", 0.98, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:right_score": [OcrBlock("10", 0.96, BBox(0.1, 0.1, 0.6, 0.6))],
            "scorebug:final_banner": [OcrBlock("FINAL", 0.98, BBox(0.1, 0.1, 0.8, 0.6))],
        },
    }
    current = None
    for index in range(0, 361):
        timestamp = index / 60.0
        mode = "live" if timestamp < 4.0 else "final"
        if mode != current:
            current = mode
            set_responses(ocr, modes[mode])
        session.ingest_frame(frame, timestamp)
    assert session.snapshot()["game_state"] == "FINAL"
    assert len(repo.finalizes) == 1
    fin = repo.finalizes[0]
    assert fin["settlement_id"] == "st-1" and fin["player_slot"] == "player1"
    assert fin["primary"] == 21.0
    assert fin["damage"] is None
    assert fin["confidence"] == 0.98
    assert fin["stats"]["points"] == 21 and fin["stats"]["opponent_points"] == 10
    # Evidence locker hook runs at end-of-match when configured
    calls: list[tuple] = []

    class FakeLocker:
        def capture_end_of_match(self, sess, now, repository, final_result=None):
            calls.append((sess.session_id, now, final_result))
            return []

    session.evidence_locker = FakeLocker()
    set_responses(ocr, modes["final"])
    session._handle_final_result({"final_result": {"outcome": "victory", "stats": {"points": 21}}}, 9.0)
    assert calls == []  # already handled for this round (dedupe)
    session.rearm_for_replay(10.0)
    assert session._final_result_handled is False
    session._handle_final_result({"final_result": {"outcome": "victory", "stats": {"points": 28}}}, 11.0)
    assert len(calls) == 1 and calls[0][2]["stats"]["points"] == 28
    assert len(repo.finalizes) == 2 and repo.finalizes[1]["primary"] == 28.0
    assert repo.rearmed and repo.rearmed[0][0] == "st-1"


def test_pubg_final_result_sends_primary_kills_damage_and_confidence():
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("pubg", player_slot="player1", gamertag="NovaClutch"))
    session._last_confidences.update({"kills": 0.97, "damage": 0.96})
    event = {
        "type": "final_result",
        "final_result": {"outcome": "victory", "stats": {"placement": 1, "kills": 4, "damage": 1245}, "live_stats": {"kills": 4}},
    }
    session._flush_events([event], 50.0)
    assert len(repo.finalizes) == 1
    fin = repo.finalizes[0]
    assert fin["primary"] == 4.0 and fin["damage"] == 1245.0
    assert fin["confidence"] == 0.97 and fin["damage_confidence"] == 0.96
    assert fin["stats"] == {"placement": 1, "kills": 4, "damage": 1245}
    # Fallback when the primary metric is absent from stats and confidence is unknown
    session2 = hub.create_session(h2h_params("warzone", player_slot="player2", gamertag="BravoGG"))
    session2._handle_final_result({"final_result": {"outcome": "defeat", "stats": {"kills": 3, "total_damage_dealt": 900}}}, 60.0)
    fin2 = repo.finalizes[-1]
    assert fin2["primary"] == 3.0 and fin2["damage"] == 900.0
    assert fin2["confidence"] is None and fin2["damage_confidence"] is None


def test_pubg_end_burst_flows_through_finalize_with_summary_table():
    profile = TemplateLoader().load("pubg").profile
    summary = profile.summary_regions[0]
    ocr = FakeVisionOcr()
    repo = FakeRepository()
    hub = make_hub(ocr=ocr, repo=repo)
    session = hub.create_session(h2h_params("pubg", gamertag="NovaClutch", team_size=4))
    frame = dark_frame()
    live = {
        "live_kills": [OcrBlock("2 KILLED", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        "live_alive": [OcrBlock("40 ALIVE", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
    }
    end = {
        "banner:center_banner": banner("WINNER WINNER CHICKEN DINNER"),
        "summary": table_blocks(
            summary, "[VNT] NovaClutch",
            {"placement": "#1", "kills": "4", "assists": "1", "damage": "1,245"},
            other=("OtherPlayer", {"placement": "#2", "kills": "3", "assists": "0", "damage": "980"}, 0.40),
        ),
        "live_kills": [],
        "live_alive": [],
    }
    current = None
    for index in range(0, 601):
        ts = index / 60.0
        mode = "live" if ts < 3.0 else "end"
        if mode != current:
            current = mode
            set_responses(ocr, live if mode == "live" else end)
        session.ingest_frame(frame, ts)
    assert session.snapshot()["game_state"] == "FINAL"
    assert len(repo.finalizes) == 1
    fin = repo.finalizes[0]
    assert fin["primary"] == 4.0 and fin["damage"] == 1245.0
    assert fin["confidence"] == pytest.approx(0.97, abs=0.01)
    assert fin["damage_confidence"] == pytest.approx(0.97, abs=0.01)


def test_hub_rearm_overtime_settlements_recreates_sessions_and_marks_armed():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    session = hub.create_session(h2h_params("madden27", player_slot="player1", twitch_user_id="1001"))
    settlement_id = session.settlement_id
    repo.replay_rows.append(
        {
            "id": settlement_id,
            "status": "OVERTIME_REPLAY",
            "h2h_match_id": H2H_ID,
            "tournament_id": None,
            "tournament_match_id": None,
            "game_id": "madden27",
            "round_no": 1,
            "overtime_round": 1,
            "player_1_gamertag": "NovaClutch",
            "player_2_gamertag": "SolsticeGG",
            "twitch_login_1": "novaclutch",
            "twitch_login_2": None,
        }
    )
    result = hub.rearm_overtime_settlements()
    assert len(result["rearmed"]) == 1
    entry = result["rearmed"][0]
    assert entry["settlement_id"] == settlement_id and entry["round_no"] == 1
    assert session.session_id in entry["session_ids"] and len(entry["session_ids"]) == 2
    assert repo.rearmed and all(item[0] == settlement_id for item in repo.rearmed)
    second = hub.get_session(entry["session_ids"][1])
    assert second is not None and second.scope_key == f"h2h:{H2H_ID}:player2"
    assert second.snapshot()["round_no"] == 1
    assert second.snapshot()["game_state"] == "WAITING" and second.auto_capture is False
    assert second.settlement["status"] == "OVERTIME_REPLAY"
    # no unarmed replay rows -> no-op
    repo.replay_rows.clear()
    assert hub.rearm_overtime_settlements() == {"rearmed": []}


def test_hub_expire_and_purge_evidence_and_endpoints():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    assert hub.expire_settlements()["processed"] == 0 and repo.expired_calls == 1

    purged: list[tuple] = []

    class FakeLocker:
        def purge_expired(self, repository, now=None):
            purged.append((repository, now))
            return {"checked": 4, "purged": 2, "failed": 0}

    hub.evidence_locker = FakeLocker()
    assert hub.purge_evidence() == {"checked": 4, "purged": 2, "failed": 0}
    assert purged and purged[0][0] is repo

    no_locker = make_hub(repo=repo)
    no_locker.evidence_locker = None
    assert no_locker.purge_evidence() == {"checked": 0, "purged": 0, "failed": 0}
    null_hub = make_hub(repo=NullVisionRepository())
    assert null_hub.expire_settlements()["configured"] is False
    assert null_hub.rearm_overtime_settlements()["configured"] is False

    reset_vision_hub()
    app = FastAPI()
    app.include_router(vision_router)
    app.dependency_overrides[get_vision_hub] = lambda: hub
    client = TestClient(app)
    assert client.post("/vision/settlements/expire").json() == {"processed": 0, "completed": 0, "disputed": 0, "advanced": 0}
    assert client.post("/vision/evidence/purge").json() == {"checked": 4, "purged": 2, "failed": 0}
    assert client.post("/vision/settlements/rearm").json() == {"rearmed": []}
    paths = set(client.get("/openapi.json").json()["paths"].keys())
    assert "/vision/settlements/expire" in paths and "/vision/settlements/rearm" in paths and "/vision/evidence/purge" in paths
    # session snapshot surfaces settlement state
    reset_vision_hub()
