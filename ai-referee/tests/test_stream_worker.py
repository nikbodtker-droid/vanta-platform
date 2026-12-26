"""Unit tests for PlayerAnalyzer safeguards and RefereeWorker scheduling/state."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from cleanup_worker import ProofRecorder
from conftest import FakeAudioProbe, FakeOCREngine, tok, words_tokens
from models import PlayerJob, WagerJob
from stream_worker import PlayerAnalyzer, RefereeWorker, StreamlinkResolver

FRAME_H, FRAME_W = 360, 640


def _mini_game_config() -> dict[str, Any]:
    """Minimal game with distinct ROI shapes so the fake OCR can dispatch by shape."""
    return {
        "display_name": "Test Arena",
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "static_counters": [
            {
                "metric": "kills",
                "label": "Kills",
                "roi": {"x": 0.0, "y": 0.0, "w": 0.15, "h": 0.15},  # shape (54, 96)
                "regex": r"(\d+)",
                "max_step": 25,
            }
        ],
        "event_banners": {},
        "scoreboard": {"enabled": False, "label": "None", "columns": []},
        "gamertag_regions": [
            {
                "name": "lobby_slot",
                "location": "lobby",
                "slot": True,
                "roi": {"x": 0.5, "y": 0.0, "w": 0.3, "h": 0.12},  # shape (43, 192)
            }
        ],
        "pre_match_hud": {"required_metrics": ["kills"]},
        "match_end": {
            "banners": [
                {
                    "name": "end_banner",
                    "roi": {"x": 0.2, "y": 0.4, "w": 0.4, "h": 0.2},  # shape (72, 256)
                    "victory_texts": ["VICTORY"],
                    "defeat_texts": ["DEFEAT"],
                }
            ]
        },
    }


def _contract_game_config() -> dict[str, Any]:
    return {
        "display_name": "Contract Arena",
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "static_counters": [
            {
                "metric": "kills",
                "label": "Kills",
                "roi": {"x": 0.0, "y": 0.0, "w": 0.15, "h": 0.15},  # (54, 96)
                "regex": r"(\d+)",
            }
        ],
        "event_banners": {
            "contract_complete": {
                "label": "Contract Complete",
                "metric": "contracts_completed",
                "roi": {"x": 0.25, "y": 0.1, "w": 0.35, "h": 0.1},  # (36, 224)
                "complete_text": "CONTRACT COMPLETE",
                "ignore_texts": ["CONTRACT FAILED", "CONTRACT ACTIVE"],
                "cooldown_seconds": 15,
                "active_contract_box": {"x": 0.03, "y": 0.1, "w": 0.2, "h": 0.15},  # (54, 128)
                "active_contract_max_age_seconds": 10,
                "contract_types": {"bounty": ["BOUNTY"], "recon": ["RECON"]},
            }
        },
        "scoreboard": {"enabled": False, "label": "None", "columns": []},
        "gamertag_regions": [
            {
                "name": "lobby_slot",
                "location": "lobby",
                "slot": True,
                "roi": {"x": 0.5, "y": 0.0, "w": 0.3, "h": 0.12},  # (43, 192)
            }
        ],
        "pre_match_hud": {"required_metrics": ["kills"]},
        "match_end": {"banners": []},
    }


def _shape_ocr(state: dict[str, Any], shape_map: dict[tuple[int, int], str]) -> FakeOCREngine:
    """Responder keyed by processed crop shape (H, W), using mutable test state."""

    def responder(img: np.ndarray):
        h, w = img.shape[:2]
        key = shape_map.get((h, w))
        if key is None:
            return []
        value = state.get(key)
        if value is None or value == "":
            return []
        conf = float(state.get(f"{key}_conf", 0.97))
        if key in {"kills", "contracts_completed"}:
            return [tok(str(value), conf)]
        if key == "banner":
            return words_tokens(str(value), conf=conf)
        if key == "active_box":
            return words_tokens(str(value), conf=conf)
        return words_tokens(str(value), conf=conf)

    return FakeOCREngine(responder)


# ---------------------------------------------------------------------------
# Gamertag verification / anti-spoofing
# ---------------------------------------------------------------------------
def test_gamertag_fuzzy_verification_saves_lobby_proof(tmp_path, make_settings):
    state = {"kills": "0", "gamertag": "Ne0nPhant0m#8821", "banner": None}
    shapes = {(54, 96): "kills", (43, 192): "gamertag", (72, 256): "banner"}
    settings = make_settings()
    proofs = ProofRecorder("gt_verify", tmp_path / "proofs")
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _mini_game_config(), {"type": "highest_total", "metric": "kills"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), settings, proofs,
    )
    frame = np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8)
    first = analyzer.process_frame(frame, 100.0)
    assert analyzer.gamertag_verified is False  # requires 2 stable frames
    assert not any(e["type"] == "gamertag_verified" for e in first["new_events"])
    second = analyzer.process_frame(frame, 101.0)
    assert analyzer.gamertag_verified is True
    assert analyzer.gamertag_verified_at == 101.0
    assert analyzer.gamertag_similarity_best == pytest.approx(1.0)
    events = [e for e in second["new_events"] if e["type"] == "gamertag_verified"]
    assert len(events) == 1 and events[0]["location"] == "lobby"
    proof = events[0]["proof"]
    assert proof and Path(proof).is_file() and proof.endswith(".jpg")
    assert "gamertag_check_player1" in Path(proof).name
    # Verified once; subsequent frames do not duplicate the event/proof.
    third = analyzer.process_frame(frame, 102.0)
    assert not any(e["type"] == "gamertag_verified" for e in third["new_events"])


def test_gamertag_mismatch_flags_for_admin_and_saves_proof(tmp_path, make_settings):
    state = {"kills": "0", "gamertag": "SpoofedRival#5521", "banner": None}
    shapes = {(54, 96): "kills", (43, 192): "gamertag", (72, 256): "banner"}
    proofs = ProofRecorder("gt_mismatch", tmp_path / "proofs")
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _mini_game_config(), {"type": "highest_total", "metric": "kills"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), make_settings(), proofs,
    )
    frame = np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8)
    analyzer.process_frame(frame, 100.0)
    result = analyzer.process_frame(frame, 101.0)
    assert analyzer.gamertag_verified is False
    assert analyzer.gamertag_mismatch is True
    mismatch_events = [e for e in result["new_events"] if e["type"] == "gamertag_mismatch"]
    assert len(mismatch_events) == 1
    assert mismatch_events[0]["observed_text"] == "SpoofedRival#5521"
    proof = mismatch_events[0]["proof"]
    assert proof and Path(proof).is_file()
    snap = analyzer.snapshot()
    assert snap["gamertag"]["mismatch"] is True and snap["gamertag"]["verified"] is False


def test_low_confidence_gamertag_is_ignored(tmp_path, make_settings):
    state = {"kills": "0", "gamertag": "NeonPhantom#8821", "gamertag_conf": 0.85, "banner": None}
    shapes = {(54, 96): "kills", (43, 192): "gamertag", (72, 256): "banner"}
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _mini_game_config(), {"type": "highest_total", "metric": "kills"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), make_settings(),
        ProofRecorder("gt_lowconf", tmp_path / "proofs"),
    )
    frame = np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8)
    for t in range(4):
        analyzer.process_frame(frame, 100.0 + t)
    assert analyzer.gamertag_verified is False and analyzer.gamertag_mismatch is False


# ---------------------------------------------------------------------------
# Pre-match HUD visibility
# ---------------------------------------------------------------------------
def test_hud_blocked_warning_then_recovery(tmp_path, make_settings):
    state = {"kills": None, "gamertag": "NeonPhantom#8821", "banner": None}
    shapes = {(54, 96): "kills", (43, 192): "gamertag", (72, 256): "banner"}
    proofs = ProofRecorder("hud_blocked", tmp_path / "proofs")
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _mini_game_config(), {"type": "highest_total", "metric": "kills"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), make_settings(pre_match_window_seconds=30.0), proofs,
    )
    frame = np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8)
    analyzer.process_frame(frame, 1000.0)
    snap = analyzer.snapshot()
    assert snap["hud"]["blocked"] is False and snap["hud"]["complete"] is False
    analyzer.process_frame(frame, 1020.0)
    assert analyzer.hud_blocked is False  # still inside the 30s window
    result = analyzer.process_frame(frame, 1030.5)
    assert analyzer.hud_blocked is True
    snap = analyzer.snapshot()
    assert snap["hud"]["blocked"] is True
    assert snap["hud"]["warning"]["code"] == "hud_blocked"
    assert snap["hud"]["warning"]["unreadable_metrics"] == ["kills"]
    events = [e for e in result["new_events"] if e["type"] == "hud_blocked"]
    assert len(events) == 1 and Path(events[0]["proof"]).is_file()
    # Repeated blocked frames do not duplicate the event/proof.
    result2 = analyzer.process_frame(frame, 1032.0)
    assert not any(e["type"] == "hud_blocked" for e in result2["new_events"])

    # HUD becomes readable: warning clears and recovery event fires.
    state["kills"] = "0"
    recovered = analyzer.process_frame(frame, 1034.0)
    assert analyzer.hud_blocked is False and analyzer.hud_complete is True
    assert any(e["type"] == "hud_recovered" for e in recovered["new_events"])
    assert analyzer.snapshot()["hud"]["warning"] is None


# ---------------------------------------------------------------------------
# Frozen frames + abrupt scene cuts
# ---------------------------------------------------------------------------
def test_frozen_frame_hash_and_scene_cut_detection(tmp_path, make_settings):
    state = {"kills": "0", "gamertag": "", "banner": None}
    shapes = {(54, 96): "kills", (72, 256): "banner"}
    settings = make_settings(frozen_frame_seconds=2.0, scene_cut_threshold=20.0, scene_cut_min_gap_seconds=2.0)
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _mini_game_config(), {"type": "highest_total", "metric": "kills"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), settings,
        ProofRecorder("integrity", tmp_path / "proofs"),
    )
    frame_a = np.zeros((FRAME_H, FRAME_W, 3), dtype=np.uint8)
    frame_b = np.full((FRAME_H, FRAME_W, 3), 255, dtype=np.uint8)

    analyzer.process_frame(frame_a, 1000.0)
    r = analyzer.process_frame(frame_a, 1001.0)
    assert analyzer.frozen is False and not any(e["type"] == "frozen_stream" for e in r["new_events"])
    r = analyzer.process_frame(frame_a, 1002.5)
    assert analyzer.frozen is True
    frozen_events = [e for e in r["new_events"] if e["type"] == "frozen_stream"]
    assert len(frozen_events) == 1 and frozen_events[0]["frozen_seconds"] == 2.5

    # Abrupt scene cut: big frame delta after the minimum gap.
    r = analyzer.process_frame(frame_b, 1003.0)
    cuts = [e for e in r["new_events"] if e["type"] == "scene_cut"]
    assert len(cuts) == 1 and cuts[0]["delta"] > 20
    # Another big change inside the 2s gap window is not double-counted.
    r = analyzer.process_frame(frame_a, 1003.5)
    assert not any(e["type"] == "scene_cut" for e in r["new_events"])
    r = analyzer.process_frame(frame_b, 1005.5)
    assert any(e["type"] == "scene_cut" for e in r["new_events"])
    snap = analyzer.snapshot()
    assert snap["integrity"]["frozen"] is True
    assert snap["integrity"]["scene_cuts_count"] == 2


# ---------------------------------------------------------------------------
# Confirmed banner + active contract cross-reference
# ---------------------------------------------------------------------------
def test_contract_banner_requires_matching_active_contract_and_cooldown(tmp_path, make_settings):
    state = {"kills": "0", "gamertag": "NeonPhantom#8821", "active_box": "RECON", "banner": "CONTRACT ACTIVE"}
    shapes = {(54, 96): "kills", (43, 192): "gamertag", (36, 224): "banner", (54, 128): "active_box"}
    proofs = ProofRecorder("contracts", tmp_path / "proofs")
    analyzer = PlayerAnalyzer(
        "player1", "test_game", _contract_game_config(),
        {"type": "first_to_target", "metric": "contracts_completed", "target": 5, "contract_type": "bounty"},
        "NeonPhantom#8821", _shape_ocr(state, shapes), make_settings(pre_match_window_seconds=0.01), proofs,
        contract_type="bounty",
    )
    frame = np.full((FRAME_H, FRAME_W, 3), 40, dtype=np.uint8)

    # Banner appears, but active contract box says RECON (match wanted BOUNTY).
    state["banner"] = "CONTRACT COMPLETE"
    for t in (1.0, 2.0, 3.0):
        result = analyzer.process_frame(frame, t)
    rejected = [e for e in result["new_events"] if e["type"] == "banner_rejected"]
    assert len(rejected) == 1
    assert rejected[0]["reason"] == "contract_type_mismatch"
    assert analyzer.verified_metrics["contracts_completed"] == 0

    # Banner disappears, active contract box switches to BOUNTY, then banner completes.
    state["banner"] = "CONTRACT ACTIVE"
    analyzer.process_frame(frame, 4.0)
    state["active_box"] = "BOUNTY"
    state["banner"] = "CONTRACT COMPLETE"
    for t in (5.0, 6.0, 7.0):
        result = analyzer.process_frame(frame, t)
    counted = [e for e in result["new_events"] if e["type"] == "banner_counted"]
    assert len(counted) == 1
    assert counted[0]["metric"] == "contracts_completed" and counted[0]["value"] == 1
    assert counted[0]["contract_type"] == "bounty" and "BOUNTY" in counted[0]["active_contract_text"]
    assert Path(counted[0]["proof"]).is_file()
    assert analyzer.verified_metrics["contracts_completed"] == 1

    # Same banner still visible must not be counted twice.
    for t in (8.0, 9.0, 10.0, 11.0):
        result = analyzer.process_frame(frame, t)
        assert not any(e["type"] == "banner_counted" for e in result["new_events"])
    assert analyzer.verified_metrics["contracts_completed"] == 1

    # Disappears and reappears 7s later: 15s cooldown debounce blocks it.
    state["banner"] = "CONTRACT ACTIVE"
    analyzer.process_frame(frame, 12.0)
    state["banner"] = "CONTRACT COMPLETE"
    for t in (13.0, 14.0, 15.0):
        result = analyzer.process_frame(frame, t)
        assert not any(e["type"] == "banner_counted" for e in result["new_events"])
    assert analyzer.verified_metrics["contracts_completed"] == 1
    assert analyzer.banners["contract_complete"].last_read.reason == "cooldown"

    # Reappears after the cooldown expires -> second event counted.
    state["banner"] = "CONTRACT ACTIVE"
    analyzer.process_frame(frame, 20.0)
    state["banner"] = "CONTRACT COMPLETE"
    for t in (23.0, 24.0):
        assert analyzer.verified_metrics["contracts_completed"] == 1
        analyzer.process_frame(frame, t)
    result = analyzer.process_frame(frame, 25.0)
    counted = [e for e in result["new_events"] if e["type"] == "banner_counted"]
    assert len(counted) == 1 and counted[0]["value"] == 2
    assert analyzer.verified_metrics["contracts_completed"] == 2


# ---------------------------------------------------------------------------
# Adaptive sampling
# ---------------------------------------------------------------------------
def _worker(tmp_path, make_settings, *, settings_overrides=None, game_cfg=None, state=None, shapes=None, audio_probe=None):
    overrides = {"sample_interval_seconds": 3.0, "fast_sample_interval_seconds": 1.0, "fast_progress_threshold": 0.8}
    if settings_overrides:
        overrides.update(settings_overrides)
    settings = make_settings(**overrides)
    job = WagerJob(
        match_id="w_adaptive",
        game="test_game",
        display_name="Test Arena",
        player1=PlayerJob("player1", "u1", "https://www.twitch.tv/alpha", "NeonPhantom#8821"),
        player2=PlayerJob("player2", "u2", "https://www.twitch.tv/bravo", "RivalAce#5521"),
        wager_config={"type": "first_to_target", "metric": "kills", "target": 10},
    )
    proofs = ProofRecorder("w_adaptive", settings.proofs_dir)
    stub_ocr = FakeOCREngine()
    worker = RefereeWorker(job, settings, game_cfg or _mini_game_config(), stub_ocr, proofs, audio_probe=audio_probe)
    return worker, settings


def test_adaptive_sampling_switches_to_fast_at_80_percent(tmp_path, make_settings):
    worker, _ = _worker(tmp_path, make_settings)
    worker.progress = 0.0
    assert worker._sample_interval("player1") == 3.0
    worker.progress = 0.79
    assert worker._sample_interval("player1") == 3.0
    worker.progress = 0.80
    assert worker._sample_interval("player1") == 1.0
    assert worker._sample_interval("player2") == 1.0
    # Burst sampling during banner confirmation or delay/grace windows is also fast.
    worker.progress = 0.0
    worker.burst_next["player1"] = True
    assert worker._sample_interval("player1") == 1.0
    worker.burst_next["player1"] = False
    worker.any_end = True
    assert worker._sample_interval("player2") == 1.0
    worker.any_end = False
    worker.final_grace_started = 123.0
    assert worker._sample_interval("player2") == 1.0


# ---------------------------------------------------------------------------
# Final grace: wait for final scoreboards to settle before locking the verdict
# ---------------------------------------------------------------------------
def test_final_grace_waits_for_final_scoreboards_before_locking(tmp_path, make_settings):
    settings = make_settings()  # final_grace_seconds=0.08 in fixture
    game_cfg = _mini_game_config()
    game_cfg["scoreboard"] = {
        "enabled": True,
        "label": "Final box score",
        "roi": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
        "name_zone": {"x1": 0.0, "x2": 0.34},
        "final_signal": True,
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "columns": [{"metric": "kills", "label": "KILLS", "x": 0.6, "required": True}],
    }
    job = WagerJob(
        match_id="w_settle",
        game="test_game",
        display_name="Test Arena",
        player1=PlayerJob("player1", "u1", "https://www.twitch.tv/alpha", "NeonPhantom#8821"),
        player2=PlayerJob("player2", "u2", "https://www.twitch.tv/bravo", "RivalAce#5521"),
        wager_config={"type": "highest_total", "metric": "kills"},
    )
    proofs = ProofRecorder("w_settle", settings.proofs_dir)
    worker = RefereeWorker(job, settings, game_cfg, FakeOCREngine(), proofs)
    for slot, kills in (("player1", 10), ("player2", 5)):
        worker.player_state[slot]["metrics"] = {"kills": kills}
        worker.player_state[slot]["metric_confidences"] = {"kills": 0.97}
        worker.player_state[slot]["snapshot"] = {"slot": slot}  # observed frames
    worker.any_end = True
    worker.end_reason = "banner"
    worker._latest_frames["player1"] = np.zeros((40, 40, 3), dtype=np.uint8)

    async def scenario():
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        # Live counters already show a winner, but the scoreboards have not settled:
        # the worker must wait instead of finalizing on the first end banner.
        first = await worker._recompute(queue, 0.0)
        assert first is False and not worker._completed
        assert worker.final_grace_started == 0.0 and worker.final_grace_reason == "settle"
        assert worker.last_eval is not None and worker.last_eval.winner_slot == "player1"

        # One final scoreboard latched -> still waiting for the second player's table.
        worker.analyzers["player1"].scoreboard.final_locked = True
        second = await worker._recompute(queue, 0.03)
        assert second is False and not worker._completed
        assert worker.ai_result is None

        # Both final scoreboards latched inside the grace window -> lock and finish early.
        worker.analyzers["player2"].scoreboard.final_locked = True
        third = await worker._recompute(queue, 0.06)
        assert third is True and worker._completed
        assert worker.ai_result is not None and worker.ai_result["winner_slot"] == "player1"
        # In-memory frames are released after proofs are written.
        assert worker._latest_frames == {}
        assert any("final_snapshot_player1" in path for path in proofs.proof_paths())

    asyncio.run(scenario())


def test_final_grace_expires_when_scoreboards_never_settle(tmp_path, make_settings):
    settings = make_settings(final_grace_seconds=0.05)
    game_cfg = _mini_game_config()
    game_cfg["scoreboard"] = {
        "enabled": True,
        "label": "Non-final scoreboard",
        "roi": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
        "name_zone": {"x1": 0.0, "x2": 0.34},
        "final_signal": False,  # e.g. R6 mid-match scoreboard: never settles early
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "columns": [{"metric": "kills", "label": "KILLS", "x": 0.6, "required": True}],
    }
    job = WagerJob(
        match_id="w_settle_expire",
        game="test_game",
        display_name="Test Arena",
        player1=PlayerJob("player1", "u1", "https://www.twitch.tv/alpha", "NeonPhantom#8821"),
        player2=PlayerJob("player2", "u2", "https://www.twitch.tv/bravo", "RivalAce#5521"),
        wager_config={"type": "highest_total", "metric": "kills"},
    )
    proofs = ProofRecorder("w_settle_expire", settings.proofs_dir)
    worker = RefereeWorker(job, settings, game_cfg, FakeOCREngine(), proofs)
    for slot, kills in (("player1", 10), ("player2", 5)):
        worker.player_state[slot]["metrics"] = {"kills": kills}
        worker.player_state[slot]["metric_confidences"] = {"kills": 0.97}
        worker.player_state[slot]["snapshot"] = {"slot": slot}
    worker.any_end = True
    worker.end_reason = "banner"

    async def scenario():
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        assert await worker._recompute(queue, 0.0) is False
        assert worker.final_grace_reason == "settle"
        # Grace expiry commits the verdict even though the scoreboard never latched.
        assert await worker._recompute(queue, 0.05) is True
        assert worker._completed and worker.ai_result["winner_slot"] == "player1"

    asyncio.run(scenario())


# ---------------------------------------------------------------------------
# Audio safeguard state
# ---------------------------------------------------------------------------
def test_audio_silence_requires_confirmations_and_creates_blocking_issue(tmp_path, make_settings):
    probe = FakeAudioProbe(silent=True)
    worker, settings = _worker(tmp_path, make_settings, audio_probe=probe)
    silent = {"available": True, "silent": True, "mean_db": -91.0, "max_db": -91.0, "error": None}
    active = {"available": True, "silent": False, "mean_db": -20.0, "max_db": -4.0, "error": None}
    worker._apply_audio("player1", silent, 1.0)
    assert worker.player_state["player1"]["stream"]["audio_silent"] is False  # needs 2 confirmations
    worker._apply_audio("player1", silent, 2.0)
    assert worker.player_state["player1"]["stream"]["audio_silent"] is True
    assert "audio_silent:player1" in worker.sticky_stream_issues
    integrity = worker._integrity_snapshot()
    assert "audio_silent:player1" in integrity["blocking_issues"]
    # Active audio resets the consecutive-silence streak for the other slot.
    worker._apply_audio("player2", silent, 3.0)
    worker._apply_audio("player2", active, 4.0)
    worker._apply_audio("player2", silent, 5.0)
    assert worker.player_state["player2"]["stream"]["audio_silent"] is False


def test_audio_probe_unavailable_is_warning_not_blocking(tmp_path, make_settings):
    worker, _ = _worker(tmp_path, make_settings, audio_probe=FakeAudioProbe(available=False))
    worker._apply_audio("player1", {"available": False, "error": "ffmpeg missing"}, 1.0)
    integrity = worker._integrity_snapshot()
    assert integrity["blocking_issues"] == []
    assert "audio_probe_unavailable:player1" in integrity["warnings"]


# ---------------------------------------------------------------------------
# Streamlink quality selection
# ---------------------------------------------------------------------------
def test_streamlink_resolver_quality_fallback():
    resolver = StreamlinkResolver("720p")
    assert resolver._pick_quality({"720p": 1, "1080p": 2, "480p": 3}) == "720p"
    assert resolver._pick_quality({"1080p": 1, "480p": 3, "360p": 4}) == "480p"
    assert resolver._pick_quality({"1080p": 1, "1440p": 2}) == "1080p"
    assert resolver._pick_quality({"best": 1, "worst": 2}) == "best"
    resolver_best = StreamlinkResolver("best")
    assert resolver_best._pick_quality({"best": 1, "720p": 2}) == "best"
