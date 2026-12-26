"""Team match (2v2 / 3v3 / 4v4) extraction, watcher metadata, stream combine and gate tests."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest

SERVICE_DIR = Path(__file__).resolve().parents[1]
TESTS_DIR = Path(__file__).resolve().parent
for _p in (str(SERVICE_DIR), str(TESTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from test_gatekeeper import build_client, make_service  # noqa: E402
from test_vision_worker import (  # noqa: E402
    FakeRepository,
    FakeVisionOcr,
    dark_frame,
    h2h_params,
    make_hub,
    roi_block,
    set_responses,
)
from gatekeeper import (  # noqa: E402
    TeamPreflightMember,
    TeamPreflightRequest,
    evaluate_team_preflight,
)
from vision_engine import OcrBlock, VisionPipeline, read_squad_rows  # noqa: E402
from vision_templates import TemplateLoader  # noqa: E402

CAPTAIN_CHECKS = {"live": "pass", "vod": "pass", "clips": "pass", "quality": "pass", "hud": "pass"}
TEAMMATE_CHECKS = {"live": "pass", "vod": "pass", "clips": "pass"}


def squad_table_blocks(region: dict, rows: list[tuple[str, dict[str, object], float]]) -> list[OcrBlock]:
    """OCR blocks for several scoreboard rows at different Y positions (ROI-relative)."""
    columns = {column["field"]: column for column in region["columns"]}
    blocks: list[OcrBlock] = []
    for gamertag, values, y in rows:
        blocks.append(roi_block(region, gamertag, 0.17, y, w=0.16, h=0.035))
        for field_name, text in values.items():
            blocks.append(roi_block(region, str(text), float(columns[field_name]["x_pct"]) / 100.0, y))
    return blocks


# ---------------------------------------------------------------------------
# Vision engine: squad row lock + summed stats
# ---------------------------------------------------------------------------
def test_read_squad_rows_sums_kills_damage_assists_and_best_placement():
    profile = TemplateLoader().load("pubg").profile
    summary = profile.summary_regions[0]
    flat = {**summary, "x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0}
    blocks = squad_table_blocks(
        flat,
        [
            ("[VNT] NovaClutch", {"placement": "#3", "kills": "4", "assists": "1", "damage": "1,245"}, 0.30),
            ("WingmanGG", {"placement": "#1", "kills": "3", "assists": "2", "damage": "980"}, 0.38),
            ("ThirdMate", {"placement": "#2", "kills": "2", "assists": "1", "damage": "1,100"}, 0.46),
            ("EnemyPlayer", {"placement": "#1", "kills": "9", "assists": "9", "damage": "9,999"}, 0.54),
        ],
    )
    # Duplicate squad tag (case variants) must not double count.
    result = read_squad_rows(blocks, ["NovaClutch", "novaClutch", "WingmanGG", "ThirdMate", "AbsentMate"], summary["columns"])
    values = result["values"]
    assert values["kills"] == 9
    assert values["damage"] == 3325
    assert values["assists"] == 4
    assert values["placement"] == 1
    assert result["matched"] == ["NovaClutch", "WingmanGG", "ThirdMate"]
    assert result["missing"] == ["AbsentMate"]
    assert len(result["rows"]) == 3


def test_vision_pipeline_team_gamertags_aggregate_summary_table():
    profile = TemplateLoader().load("pubg").profile
    summary = profile.summary_regions[0]
    # OCR blocks returned by the engine are relative to the summary ROI crop.
    rows = [
        ("[VNT] CapGT", {"placement": "#3", "kills": "4", "assists": "1", "damage": "1,245"}, 0.30),
        ("Mate2GT", {"placement": "#1", "kills": "3", "assists": "2", "damage": "980"}, 0.38),
        ("Mate3GT", {"placement": "#2", "kills": "2", "assists": "1", "damage": "1,100"}, 0.46),
        ("OtherClan", {"placement": "#1", "kills": "8", "assists": "5", "damage": "8,888"}, 0.54),
    ]
    ocr = FakeVisionOcr()
    set_responses(ocr, {str(summary.get("id") or "table"): squad_table_blocks(summary, rows)})
    pipeline = VisionPipeline(profile, ocr, gamertag="CapGT", team_gamertags=["CapGT", "Mate2GT", "Mate3GT"])
    values = pipeline._extract_table(dark_frame(), summary)
    assert values["kills"] == 9 and values["damage"] == 3325 and values["assists"] == 4
    assert values["placement"] == 1
    squad = pipeline._last_squad_read
    assert squad is not None and len(squad["matched"]) == 3 and squad["missing"] == []


# ---------------------------------------------------------------------------
# Vision worker: team session metadata + separate-lobby stream combine
# ---------------------------------------------------------------------------
def test_team_session_open_settlement_carries_roster_payment_mode_and_split():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    session = hub.create_session(
        h2h_params(
            "warzone",
            team_size=2,
            team_role="captain",
            team_gamertags=["NovaClutch", "WingmanGG"],
            team_payment_mode="captain_covers",
            team_split={"teammate1": 30},
        )
    )
    opened = repo.settlements[0]["payload"]
    metadata = opened["metadata"]
    assert metadata["team_size"] == 2
    assert metadata["team_role"] == "captain"
    assert metadata["team_payment_mode"] == "captain_covers"
    assert metadata["team_split"] == {"teammate1": 30}
    assert metadata["team_gamertags"] == ["NovaClutch", "WingmanGG"]
    assert metadata["combine_streams"] is False
    roster = metadata["team_roster"]
    assert roster["player1"][0]["role"] == "captain" and roster["player1"][0]["gamertag"] == "NovaClutch"
    assert roster["player1"][1]["role"] == "teammate" and roster["player1"][1]["gamertag"] == "WingmanGG"
    snap = session.snapshot()
    assert snap["team_gamertags"] == ["NovaClutch", "WingmanGG"]
    assert snap["team_payment_mode"] == "captain_covers"


def test_explicit_roster_uses_player_profile_uuid_not_twitch_user_id():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    profile_uuid = "11111111-1111-4111-8111-111111111111"
    session = hub.create_session(
        h2h_params(
            "warzone",
            team_size=2,
            team_role="captain",
            team_gamertags=["NovaClutch", "WingmanGG"],
            team_roster=[{"gamertag": "NovaClutch", "role": "captain"}, {"gamertag": "WingmanGG", "role": "teammate"}],
            player_user_id=profile_uuid,
            twitch_user_id="1001",
        )
    )
    roster = session.team_roster_payload()["player1"]
    assert roster[0]["user_id"] == profile_uuid
    assert roster[1]["user_id"] is None
    # Without a profile UUID, never store the numeric Twitch ID as user_id.
    plain = hub.create_session(
        h2h_params(
            "warzone",
            team_size=2,
            team_role="captain",
            team_gamertags=["NovaClutch", "WingmanGG"],
            team_roster=[{"gamertag": "NovaClutch", "role": "captain"}],
            twitch_user_id="1001",
        )
    )
    assert plain.team_roster_payload()["player1"][0]["user_id"] is None


def test_legacy_team_size_without_team_context_omits_team_metadata():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    hub.create_session(h2h_params("pubg", team_size=4))
    metadata = repo.settlements[0]["payload"]["metadata"]
    assert metadata["team_size"] == 4
    assert "team_roster" not in metadata and "team_payment_mode" not in metadata
    assert "team_gamertags" not in metadata and "combine_streams" not in metadata


def test_separate_lobby_team_streams_combine_totals_for_one_side():
    repo = FakeRepository()
    hub = make_hub(repo=repo)
    common = dict(
        game_id="warzone",
        team_size=2,
        team_gamertags=["CapGT", "MateGT"],
        team_payment_mode="split_entry",
        combine_streams=True,
    )
    cap = hub.create_session(
        h2h_params(**common, player_slot="player1", gamertag="CapGT", twitch_login="capgt", team_role="captain")
    )
    mate = hub.create_session(
        h2h_params(**common, player_slot="player1", gamertag="MateGT", twitch_login="mategt", team_role="teammate")
    )
    assert repo.settlements[0]["payload"]["metadata"]["combine_streams"] is True

    cap._last_confidences.update({"kills": 0.96, "damage": 0.95})
    cap._handle_final_result(
        {"final_result": {"outcome": "victory", "stats": {"kills": 5, "damage": 1200, "assists": 1}}}, 10.0
    )
    # Barrier: the first stream must not finalize a partial squad total.
    assert repo.finalizes == []

    mate._last_confidences.update({"kills": 0.94, "damage": 0.93})
    mate._handle_final_result(
        {"final_result": {"outcome": "victory", "stats": {"kills": 4, "damage": 800, "assists": 2}}}, 11.0
    )
    assert len(repo.finalizes) == 1
    combined = repo.finalizes[-1]
    assert combined["primary"] == 9.0 and combined["damage"] == 2000.0
    assert combined["stats"]["kills"] == 9 and combined["stats"]["damage"] == 2000
    assert combined["stats"]["assists"] == 3
    assert combined["confidence"] == pytest.approx(0.94)
    assert combined["damage_confidence"] == pytest.approx(0.93)
    team = combined["stats"]["team"]
    assert team["size"] == 2 and team["combine_streams"] is True
    assert sorted(m["gamertag"] for m in team["combined_streams"]) == ["CapGT", "MateGT"]

    # Overtime replay: re-arming clears the separate-lobby totals for the new round.
    cap.rearm_for_replay(20.0)
    mate.rearm_for_replay(20.0)
    cap._last_confidences.update({"kills": 0.96, "damage": 0.95})
    cap._handle_final_result(
        {"final_result": {"outcome": "victory", "stats": {"kills": 1, "damage": 100, "assists": 0}}}, 21.0
    )
    assert len(repo.finalizes) == 1
    mate._last_confidences.update({"kills": 0.95, "damage": 0.94})
    mate._handle_final_result(
        {"final_result": {"outcome": "victory", "stats": {"kills": 2, "damage": 200, "assists": 0}}}, 22.0
    )
    replay_total = repo.finalizes[-1]
    assert replay_total["primary"] == 3.0 and replay_total["damage"] == 300.0


# ---------------------------------------------------------------------------
# Gatekeeper: team preflight evaluation + service
# ---------------------------------------------------------------------------
def _member(side: str, role: str, checks: dict[str, str], *, channel: str | None = "chan", required: bool = True) -> dict:
    return {
        "team_side": side,
        "player_slot": "player1" if side == "A" else "player2",
        "role": role,
        "required": required,
        "channel": channel,
        "in_game_gamertag": f"GT_{side}_{role}",
        "checks": {key: {"status": status} for key, status in checks.items()},
    }


def _full_team(team_size: int) -> list[dict]:
    members: list[dict] = []
    for side in ("A", "B"):
        members.append(_member(side, "captain", CAPTAIN_CHECKS))
        for index in range(team_size - 1):
            members.append(_member(side, "teammate", TEAMMATE_CHECKS, channel=f"mate_{side}_{index}"))
    return members


def test_evaluate_team_preflight_requires_all_squad_members_to_pass():
    passed = evaluate_team_preflight(_full_team(3), team_size=3)
    assert passed["passed"] is True
    assert passed["failed_members"] == []
    assert passed["sides"]["A"]["registered"] == 3 and passed["sides"]["A"]["roster_complete"] is True
    assert passed["sides"]["B"]["required_members"] == 3 and passed["sides"]["B"]["passed_members"] == 3

    bad = _full_team(2)
    bad[1]["checks"]["vod"] = {"status": "fail"}
    failed = evaluate_team_preflight(bad, team_size=2)
    assert failed["passed"] is False
    assert len(failed["failed_members"]) == 1
    assert failed["failed_members"][0]["role"] == "teammate"
    assert failed["failed_members"][0]["reason"] == "checks_failed"
    assert failed["failed_members"][0]["failed_checks"] == ["vod"]

    no_channel = _full_team(2)
    no_channel[1]["channel"] = None
    missing = evaluate_team_preflight(no_channel, team_size=2)
    assert missing["passed"] is False
    assert missing["failed_members"][0]["reason"] == "missing_channel"
    assert set(missing["failed_members"][0]["missing_checks"]) == {"live", "vod", "clips"}


def test_evaluate_team_preflight_requires_captain_full_module_a():
    members = _full_team(2)
    members[0]["checks"]["hud"] = {"status": "fail"}
    result = evaluate_team_preflight(members, team_size=2)
    assert result["passed"] is False
    assert result["sides"]["A"]["captain_passed"] is False
    reasons = {(f["team_side"], f["role"], f["reason"]) for f in result["failed_members"]}
    assert ("A", "captain", "checks_failed") in reasons
    assert ("A", "captain", "captain_missing_or_failed") in reasons
    captain_fail = next(f for f in result["failed_members"] if f["role"] == "captain" and f["reason"] == "checks_failed")
    assert captain_fail["failed_checks"] == ["hud"]


def test_evaluate_team_preflight_incomplete_roster_and_optional_teammates():
    captains_only = [_member("A", "captain", CAPTAIN_CHECKS), _member("B", "captain", CAPTAIN_CHECKS)]
    incomplete = evaluate_team_preflight(captains_only, team_size=3, require_teammates=True)
    assert incomplete["passed"] is False
    assert {f["reason"] for f in incomplete["failed_members"]} == {"roster_incomplete"}

    optional = _full_team(2)
    optional[1]["required"] = False
    optional[1]["checks"]["clips"] = {"status": "fail"}
    optional[3]["required"] = False
    optional[3]["channel"] = None
    skipped = evaluate_team_preflight(optional, team_size=2, require_teammates=True)
    assert skipped["passed"] is True
    assert skipped["members"][1]["required"] is False and skipped["members"][1]["passed"] is False
    assert skipped["sides"]["A"]["passed_members"] == 1 and skipped["sides"]["B"]["passed_members"] == 1

    relaxed = evaluate_team_preflight(
        [_member("A", "captain", CAPTAIN_CHECKS), _member("B", "captain", CAPTAIN_CHECKS),
         _member("A", "teammate", {}, channel=None)],
        team_size=3,
        require_teammates=False,
    )
    assert relaxed["passed"] is True


def test_team_preflight_request_normalizes_3v3_and_4v4_sizes():
    members = [TeamPreflightMember(channel="novastriker", in_game_gamertag="GT", player_slot="player1", team_side="A", role="captain")]
    req3 = TeamPreflightRequest(format="3v3", members=members)
    assert req3.team_size == 3 and req3.format == "3v3"
    req4 = TeamPreflightRequest(format="4v4", members=members)
    assert req4.team_size == 4 and req4.format == "4v4"
    req_size = TeamPreflightRequest(team_size=2, members=members)
    assert req_size.format == "2v2"


def test_team_preflight_endpoint_passes_full_squad_and_blocks_missing_teammate():
    client = build_client(make_service())
    base_members = [
        {"channel": "novastriker", "in_game_gamertag": "NovaStriker#1234", "player_slot": "player1", "team_side": "A", "role": "captain"},
        {"channel": "matea", "in_game_gamertag": "MateA", "player_slot": "player1", "team_side": "A", "role": "teammate"},
        {"channel": "rival", "in_game_gamertag": "NovaStriker#1234", "player_slot": "player2", "team_side": "B", "role": "captain"},
        {"channel": "mateb", "in_game_gamertag": "MateB", "player_slot": "player2", "team_side": "B", "role": "teammate"},
    ]
    payload = {
        "match_id": "team-2v2-1",
        "format": "2v2",
        "payment_mode": "split_entry",
        "h2h_match_id": "11111111-1111-4111-8111-111111111111",
        "members": base_members,
    }
    response = client.post("/gatekeeper/team-preflight", json=payload)
    assert response.status_code == 200
    body = response.json()
    assert body["passed"] is True and body["team_size"] == 2 and body["format"] == "2v2"
    assert body["rules"]["captain_required"] is True and body["rules"]["teammates_required"] is True
    assert body["rules"]["captain_checks"] == ["live", "vod", "clips", "quality", "hud"]
    assert body["rules"]["teammate_checks"] == ["live", "vod", "clips"]
    assert len(body["members"]) == 4 and body["failed_members"] == []
    assert body["members"][0]["preflight_passed"] and body["members"][2]["preflight_passed"]
    assert all(
        m["checks"][check]["status"] == "pass"
        for m in body["members"]
        for check in ("live", "vod", "clips")
    )
    assert body["sides"]["A"]["captain_passed"] and body["sides"]["B"]["captain_passed"]
    assert body["sides"]["A"]["roster_complete"] and body["sides"]["B"]["roster_complete"]

    missing = {**payload, "members": [dict(m) for m in base_members]}
    missing["members"][3]["channel"] = ""
    failed = client.post("/gatekeeper/team-preflight", json=missing).json()
    assert failed["passed"] is False
    assert failed["failed_members"][0]["reason"] == "missing_channel"
    assert failed["failed_members"][0]["gamertag"] == "MateB"
    assert failed["sides"]["B"]["passed_members"] == 1


def test_team_preflight_service_blocks_3v3_teammate_that_fails_vod(monkeypatch):
    service = make_service()

    def fake_preflight(request):
        checks = {key: {"status": "pass", "id": key} for key in CAPTAIN_CHECKS}
        if request.channel == "mate2":
            checks["vod"] = {"status": "fail", "id": "vod"}
        failed = [key for key, info in checks.items() if info["status"] != "pass"]
        return {
            "passed": not failed,
            "checks": [{"id": key, **info} for key, info in checks.items()],
            "failed_checks": failed,
            "skipped_checks": [],
            "stream": {"type": "live"},
            "user": {"id": "42", "login": request.channel},
        }

    monkeypatch.setattr(service, "preflight", fake_preflight)
    members = [
        TeamPreflightMember(channel="capA", in_game_gamertag="A#1", player_slot="player1", team_side="A", role="captain"),
        TeamPreflightMember(channel="mate1", in_game_gamertag="A#2", player_slot="player1", team_side="A"),
        TeamPreflightMember(channel="mate2", in_game_gamertag="A#3", player_slot="player1", team_side="A"),
        TeamPreflightMember(channel="capB", in_game_gamertag="B#1", player_slot="player2", team_side="B", role="captain"),
        TeamPreflightMember(channel="mate3", in_game_gamertag="B#2", player_slot="player2", team_side="B"),
        TeamPreflightMember(channel="mate4", in_game_gamertag="B#3", player_slot="player2", team_side="B"),
    ]
    request = TeamPreflightRequest(format="3v3", payment_mode="captain_covers", h2h_match_id="m-3v3", members=members)
    result = service.team_preflight(request)
    assert result["passed"] is False and result["team_size"] == 3
    assert len(result["failed_members"]) == 1
    failed = result["failed_members"][0]
    assert failed["team_side"] == "A" and failed["role"] == "teammate"
    assert failed["failed_checks"] == ["vod"] and failed["reason"] == "checks_failed"
    assert result["members"][2]["passed"] is False
    assert result["members"][0]["passed"] is True and result["members"][3]["passed"] is True
