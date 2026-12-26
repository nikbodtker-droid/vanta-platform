"""Unit tests for Layer 1 vision/OCR readers and text helpers."""

from __future__ import annotations

import numpy as np
import pytest

from conftest import FakeOCREngine, tok, words_tokens
from ocr_readers import (
    GAMERTAG_MATCH_THRESHOLD,
    ROI,
    BannerTracker,
    CounterReader,
    MatchEndDetector,
    ScoreboardReader,
    ScoreboardReading,
    TemporalSmoother,
    contract_type_matches,
    crop_normalized,
    filter_tokens,
    gamertag_similarity,
    normalize_banner_text,
    parse_number,
    preprocess_image,
    read_active_contract_box,
    read_text_region,
    tokens_text,
)


def _frame(h: int = 200, w: int = 400, value: int = 30) -> np.ndarray:
    return np.full((h, w, 3), value, dtype=np.uint8)


# ---------------------------------------------------------------------------
# ROI + preprocessing
# ---------------------------------------------------------------------------
def test_roi_validation():
    ROI.from_dict({"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0})
    with pytest.raises(ValueError):
        ROI.from_dict({"x": 0.9, "y": 0.0, "w": 0.2, "h": 0.1})
    with pytest.raises(ValueError):
        ROI.from_dict({"x": -0.1, "y": 0.0, "w": 0.2, "h": 0.1})
    with pytest.raises(ValueError):
        ROI.from_dict({"x": 0.0, "y": 0.0, "w": 0.0, "h": 0.1})
    with pytest.raises(ValueError):
        ROI.from_dict({"x": 0.0, "y": 0.0, "w": 0.2})
    with pytest.raises(ValueError):
        ROI.from_dict({"x": "a", "y": 0.0, "w": 0.2, "h": 0.1})


@pytest.mark.parametrize(
    "width,height,expected",
    [(1280, 720, (72, 128)), (1920, 1080, (108, 192)), (3840, 2160, (216, 384))],
)
def test_normalized_roi_crop_is_resolution_independent(width, height, expected):
    frame = np.zeros((height, width, 3), dtype=np.uint8)
    roi = {"x": 0.1, "y": 0.1, "w": 0.1, "h": 0.1}
    x1, y1, x2, y2 = ROI.from_dict(roi).to_pixels(width, height)
    frame[y1:y2, x1:x2] = 255
    crop = crop_normalized(frame, roi)
    assert crop.shape[:2] == expected
    assert crop.mean() == 255


def test_preprocess_modes():
    crop = np.zeros((20, 40, 3), dtype=np.uint8)
    crop[:, :20] = 255
    gray = preprocess_image(crop, {"grayscale": True, "upscale": 2.0, "threshold": None})
    assert gray.shape == (40, 80)
    assert gray[:, 0].mean() > 240 and gray[:, -1].mean() < 15  # cubic upscale preserves the two halves
    otsu_up = preprocess_image(crop, {"grayscale": True, "upscale": 2.0, "threshold": "otsu"})
    assert otsu_up.shape == (40, 80) and len(np.unique(otsu_up)) == 2
    otsu = preprocess_image(crop, {"grayscale": True, "upscale": 1.0, "threshold": "otsu"})
    assert otsu.shape == (20, 40) and len(np.unique(otsu)) == 2
    adaptive = preprocess_image(crop, {"grayscale": True, "upscale": 1.0, "threshold": "adaptive"})
    assert adaptive.shape == (20, 40)
    binary = preprocess_image(crop, {"grayscale": True, "upscale": 1.0, "threshold": 100})
    assert set(np.unique(binary)).issubset({0, 255})
    inverted = preprocess_image(crop, {"grayscale": True, "upscale": 1.0, "threshold": None, "invert": True})
    assert inverted[0, 0] == 0 and inverted[0, -1] == 255
    with pytest.raises(ValueError):
        preprocess_image(crop, {"upscale": 99})
    with pytest.raises(ValueError):
        preprocess_image(crop, {"threshold": "bogus"})


# ---------------------------------------------------------------------------
# Text / gamertag / number helpers
# ---------------------------------------------------------------------------
def test_filter_tokens_enforces_090_confidence_gate():
    tokens = [tok("12", 0.90), tok("13", 0.8999), tok("KILLS", 0.99), tok("x", 0.0)]
    kept = filter_tokens(tokens, 0.90)
    assert [t.text for t in kept] == ["12", "KILLS"]


def test_gamertag_similarity_fuzzy_and_confusion_tolerant():
    expected = "NeonPhantom#8821"
    assert gamertag_similarity("NeonPhantom#8821", expected) == 1.0
    assert gamertag_similarity("neonphantom#8821", expected) == 1.0
    # 0/O and 1/I style confusion canonicalizes to the same tag.
    assert gamertag_similarity("Ne0nPhant0m#8821", expected) == 1.0
    # One OCR substitution stays above the 85% threshold.
    minor = gamertag_similarity("NeonPhantorn#8821", expected)
    assert minor >= GAMERTAG_MATCH_THRESHOLD
    # Different player name is rejected.
    assert gamertag_similarity("OtherPlayer#1111", expected) < 0.5
    # Kill-feed line containing the tag (sliding window) is recognized.
    assert gamertag_similarity("Eliminated OtherGuy NeonPhantom#8821", expected) >= 0.95
    # Missing gamertag is rejected.
    assert gamertag_similarity("", expected) == 0.0


def test_parse_number_and_banner_normalization():
    assert parse_number("KILLS 12") == 12
    assert parse_number("O") == 0
    assert parse_number("l5") == 15
    assert parse_number("-3") == -3
    assert parse_number("3,5", r"(\d+)[.,](\d+)", group=2, value_type="float") == 5.0
    assert parse_number("abc") is None
    assert normalize_banner_text("  contract--complete!! ") == "CONTRACT COMPLETE"
    assert normalize_banner_text("Contract:    Complete") == "CONTRACT COMPLETE"
    assert tokens_text([tok("COMPLETE", x1=100, y1=10), tok("CONTRACT", x1=10, y1=11)]) == "CONTRACT COMPLETE"


# ---------------------------------------------------------------------------
# TemporalSmoother + CounterReader
# ---------------------------------------------------------------------------
def test_temporal_smoother_requires_three_identical_frames():
    smoother = TemporalSmoother(3)
    assert not smoother.update(1) and smoother.streak == 1
    assert not smoother.update(1) and smoother.streak == 2
    assert smoother.update(1) and smoother.stable_value == 1
    assert not smoother.update(2) and smoother.candidate == 2 and smoother.streak == 1
    assert not smoother.update(2)
    assert smoother.update(2)


def test_counter_reader_confidence_gate_smoothing_jump_and_decrease_rejection():
    state = {"value": "3", "conf": 0.98}
    engine = FakeOCREngine(lambda img: [tok(state["value"], state["conf"])])
    reader = CounterReader(
        {"metric": "kills", "roi": {"x": 0.0, "y": 0.0, "w": 0.25, "h": 0.2}, "regex": r"(\d+)", "max_step": 10},
        engine,
        confidence_gate=0.90,
        stable_frames=3,
    )
    frame = _frame()

    # Below confidence gate (0.89): discarded completely.
    state["conf"] = 0.89
    for t in range(3):
        assert reader.read(frame, float(t)) is None
    assert reader.current is None

    # Three identical high-confidence frames establish the reading.
    state.update(value="3", conf=0.97)
    assert reader.read(frame, 10.0) is None
    assert reader.read(frame, 11.0) is None
    update = reader.read(frame, 12.0)
    assert update is not None and update.value == 3 and reader.current == 3

    # Same value again is stable immediately.
    same = reader.read(frame, 13.0)
    assert same is not None and not same.changed and same.value == 3

    # Value 4 needs 3 consecutive frames then is accepted.
    state["value"] = "4"
    assert reader.read(frame, 14.0) is None and reader.read(frame, 15.0) is None
    update = reader.read(frame, 16.0)
    assert update is not None and update.value == 4 and update.changed and update.previous == 3

    # Backwards decrease (4 -> 2) is rejected even after 3 frames.
    state["value"] = "2"
    for t in (17.0, 18.0, 19.0, 20.0):
        assert reader.read(frame, t) is None
    assert reader.current == 4
    assert any(r["reason"] == "backwards_decrease" for r in reader.rejections)

    # Impossible jump (4 -> 30, max_step 10) is rejected.
    state["value"] = "30"
    for t in (21.0, 22.0, 23.0, 24.0):
        assert reader.read(frame, t) is None
    assert reader.current == 4
    assert any(r["reason"] == "impossible_jump" for r in reader.rejections)

    # Valid next value accepted again after 3 frames.
    state["value"] = "5"
    assert reader.read(frame, 25.0) is None and reader.read(frame, 26.0) is None
    update = reader.read(frame, 27.0)
    assert update is not None and update.value == 5


def test_counter_reader_allow_decrease_and_min_max():
    state = {"value": "5"}
    engine = FakeOCREngine(lambda img: [tok(state["value"], 0.96)])
    reader = CounterReader(
        {
            "metric": "placement",
            "roi": {"x": 0.0, "y": 0.0, "w": 0.2, "h": 0.2},
            "regex": r"(\d+)",
            "allow_decrease": True,
            "max_step": 10,
            "min_value": 1,
            "max_value": 100,
        },
        engine,
        stable_frames=3,
    )
    frame = _frame()
    for t in range(3):
        reader.read(frame, float(t))
    assert reader.current == 5
    state["value"] = "0"  # below min_value=1 -> rejected
    for t in range(3, 8):
        assert reader.read(frame, float(t)) is None
    assert reader.current == 5
    state["value"] = "2"
    for t in (8.0, 9.0):
        reader.read(frame, t)
    update = reader.read(frame, 10.0)
    assert update is not None and update.value == 2  # decreases allowed when configured


# ---------------------------------------------------------------------------
# Confirmed event banners + active contract cross-reference
# ---------------------------------------------------------------------------
def _banner_cfg() -> dict:
    return {
        "label": "Contract Complete",
        "metric": "contracts_completed",
        "roi": {"x": 0.2, "y": 0.1, "w": 0.6, "h": 0.15},
        "complete_text": "CONTRACT COMPLETE",
        "ignore_texts": ["CONTRACT FAILED", "CONTRACT ACTIVE", "CONTRACT IN PROGRESS"],
        "cooldown_seconds": 15,
        "contract_types": {"bounty": ["BOUNTY"], "recon": ["RECON"], "supply_run": ["SUPPLY RUN", "SUPPLY"]},
    }


def test_banner_tracker_exact_text_three_frame_confirm_and_ignore_failed():
    state = {"text": "CONTRACT ACTIVE", "conf": 0.97}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"], conf=state["conf"]))
    tracker = BannerTracker("contract_complete", _banner_cfg(), engine, stable_frames=3, confidence_gate=0.90)
    frame = _frame()

    # Active/uncompleted contract overlay is explicitly ignored.
    for t in (1.0, 2.0, 3.0):
        read = tracker.read(frame, t)
        assert not read.event and read.ignored and read.reason == "ignored_text"
    # "CONTRACT FAILED" is explicitly ignored.
    state["text"] = "CONTRACT FAILED"
    for t in (4.0, 5.0, 6.0):
        read = tracker.read(frame, t)
        assert not read.event and read.ignored
    # "CONTRACT COMPLETE" requires 3 consecutive identical readings.
    state["text"] = "CONTRACT COMPLETE"
    first = tracker.read(frame, 10.0)
    second = tracker.read(frame, 11.0)
    assert not first.event and first.reason == "confirming"
    assert not second.event and second.reason == "confirming"
    third = tracker.read(frame, 12.0)
    assert third.event and third.reason == "confirmed_complete"
    assert third.metric == "contracts_completed"
    tracker.mark_counted(12.0, raw_text=third.raw_text, confidence=third.confidence)

    # Same banner still visible: never double-counted while presence is active.
    for t in (13.0, 14.0, 15.0, 16.0):
        read = tracker.read(frame, t)
        assert not read.event
    # Low confidence text is discarded entirely.
    state["conf"] = 0.80
    for t in (17.0, 18.0, 19.0):
        read = tracker.read(frame, t)
        assert not read.event and not read.matched_complete

    # Banner disappears, then reappears within the 15s cooldown: debounced.
    state.update(conf=0.97, text="CONTRACT ACTIVE")
    tracker.read(frame, 20.0)
    state["text"] = "CONTRACT COMPLETE"
    for t in (21.0, 22.0):
        assert not tracker.read(frame, t).event
    cooldown_read = tracker.read(frame, 23.0)  # 11s since last counted at t=12
    assert not cooldown_read.event and cooldown_read.reason == "cooldown"

    # It must disappear and reappear; once >= 15s have passed it counts again.
    state["text"] = "CONTRACT ACTIVE"
    tracker.read(frame, 30.0)
    state["text"] = "CONTRACT COMPLETE"
    for t in (28.0, 29.0):
        pass
    r1 = tracker.read(frame, 31.0)
    r2 = tracker.read(frame, 32.0)
    r3 = tracker.read(frame, 33.0)  # 21s since last counted
    assert not r1.event and not r2.event
    assert r3.event and len(tracker.counted_events) == 1
    tracker.mark_counted(33.0)
    assert len(tracker.counted_events) == 2


def test_banner_tracker_rearms_after_sustained_unreadable_gap():
    state = {"text": "CONTRACT COMPLETE", "conf": 0.97}

    def responder(img):
        if not state["text"]:
            return []
        return words_tokens(state["text"], conf=state["conf"])

    tracker = BannerTracker("contract_complete", _banner_cfg(), FakeOCREngine(responder), stable_frames=3, confidence_gate=0.90)
    frame = _frame()
    # First confirmed banner at t=12.
    for t in (10.0, 11.0, 12.0):
        read = tracker.read(frame, t)
    assert read.event and tracker.presence_active
    tracker.mark_counted(12.0)

    # One dropped OCR frame does NOT end presence: the same banner still visible afterwards
    # must not be counted again.
    state["text"] = ""
    tracker.read(frame, 13.0)
    assert tracker.presence_active is True
    state["text"] = "CONTRACT COMPLETE"
    for t in (14.0, 15.0, 16.0):
        read = tracker.read(frame, t)
        assert not read.event
    assert len(tracker.counted_events) == 1

    # Sustained unreadable/blank crops (banner faded out, no intermediate "CONTRACT ACTIVE"
    # text) reset presence; after the 15s cooldown a fresh banner counts again.
    state["text"] = ""
    for t in (17.0, 18.0, 19.0, 20.0, 25.0, 30.0, 31.0):
        read = tracker.read(frame, t)
        assert not read.event
    assert tracker.presence_active is False
    state["text"] = "CONTRACT COMPLETE"
    for t in (32.0, 33.0):
        assert not tracker.read(frame, t).event
    second = tracker.read(frame, 34.0)  # 22s after t=12 -> cooldown expired
    assert second.event and second.reason == "confirmed_complete"
    tracker.mark_counted(34.0)
    assert len(tracker.counted_events) == 2

    # A blank gap shorter than the cooldown re-arms presence but still debounces the repeat.
    state["text"] = ""
    for t in (35.0, 36.0, 37.0):
        tracker.read(frame, t)
    assert tracker.presence_active is False
    state["text"] = "CONTRACT COMPLETE"
    for t in (38.0, 39.0):
        assert not tracker.read(frame, t).event
    blocked = tracker.read(frame, 40.0)  # only 6s after t=34
    assert not blocked.event and blocked.reason == "cooldown"
    assert len(tracker.counted_events) == 2


def test_banner_tracker_rejects_extra_words_and_failed_variant():
    state = {"text": "CONTRACT COMPLETE\nBONUS"}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"]))
    tracker = BannerTracker("contract_complete", _banner_cfg(), engine, stable_frames=3)
    frame = _frame()
    for t in range(3):
        read = tracker.read(frame, float(t))
        assert not read.event and not read.matched_complete
    state["text"] = "CONTRACT FAILED COMPLETE"
    for t in range(3, 6):
        read = tracker.read(frame, float(t))
        assert not read.event and read.ignored


def test_contract_type_matching_and_active_contract_box():
    cfg = _banner_cfg()
    assert contract_type_matches("BOUNTY: Eliminate a target", "bounty", cfg)
    assert contract_type_matches("Supply Run", "supply_run", cfg)
    assert contract_type_matches("SUPPLY", "supply-run", cfg)
    assert not contract_type_matches("RECON: Scout the area", "bounty", cfg)

    state = {"text": "BOUNTY"}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"], conf=0.96))
    frame = _frame()
    reading = read_active_contract_box(frame, {"x": 0.0, "y": 0.0, "w": 0.2, "h": 0.1}, engine)
    assert reading is not None and reading["text"] == "BOUNTY" and reading["confidence"] >= 0.9
    state["text"] = ""
    assert read_active_contract_box(frame, {"x": 0.0, "y": 0.0, "w": 0.2, "h": 0.1}, engine) is None


def test_read_text_region_gate():
    engine = FakeOCREngine(lambda img: words_tokens("NeonPhantom#8821", conf=0.95, height=200))
    frame = _frame(600, 1200)
    region = {"roi": {"x": 0.0, "y": 0.0, "w": 0.3, "h": 0.1}}
    reading = read_text_region(frame, region, engine, confidence_gate=0.90)
    assert reading is not None
    text, conf = reading
    assert "NeonPhantom" in text and conf == pytest.approx(0.95)


# ---------------------------------------------------------------------------
# Row-based scoreboard reader
# ---------------------------------------------------------------------------
def _scoreboard_engine(state):
    def responder(img):
        h, w = img.shape[:2]
        tokens = []
        if state.get("text_rows", True):
            # Player row: name on the left, stat columns to the right.
            tokens += [
                tok("NeonPhantom#8821", 0.97, 10, 100, 220, 130),
                tok("OtherGuy", 0.97, 10, 200, 150, 230),
            ]
            if state.get("show_left_noise", True):
                tokens.append(tok("99", 0.97, 250, 102, 280, 128))  # right of name, not aligned to columns
        conf = state.get("stat_conf", 0.96)
        if state.get("stats", True):
            tokens += [
                tok(state.get("kills", "12"), conf, 530, 102, 570, 128),
                tok(state.get("damage", "3450"), conf, 720, 104, 780, 130),
                # Opponent row stats must not bleed into the player's row.
                tok("30", 0.97, 530, 202, 570, 228),
                tok("9999", 0.97, 720, 204, 780, 230),
            ]
        return tokens

    return FakeOCREngine(responder)


def _scoreboard_cfg() -> dict:
    return {
        "enabled": True,
        "label": "Test Scoreboard",
        "roi": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
        "name_zone": {"x1": 0.0, "x2": 0.34},
        "row_tolerance": 0.03,
        "column_tolerance": 0.035,
        "final_signal": True,
        "columns": [
            {"metric": "kills", "label": "KILLS", "x": 0.55, "required": True},
            {"metric": "damage", "label": "DAMAGE", "x": 0.75, "required": True},
        ],
    }


def test_scoreboard_reader_locates_gamertag_then_extracts_aligned_columns():
    state = {"kills": "12", "damage": "3450"}
    engine = _scoreboard_engine(state)
    reader = ScoreboardReader(_scoreboard_cfg(), engine, confidence_gate=0.90, stable_frames=3)
    frame = _frame(600, 1000)

    assert reader.read(frame, "NeonPhantom#8821", 1.0) is None  # confirming
    assert reader.read(frame, "NeonPhantom#8821", 2.0) is None
    reading = reader.read(frame, "NeonPhantom#8821", 3.0)
    assert reading is not None
    assert reading.metrics == {"kills": 12, "damage": 3450}
    assert reading.similarity >= GAMERTAG_MATCH_THRESHOLD
    assert reading.confidence >= 0.90
    assert reading.is_final is True  # final_signal latched once
    assert reader.final_locked is True
    # State lock: no further readings after the final scoreboard latch.
    assert reader.read(frame, "NeonPhantom#8821", 4.0) is None


def test_scoreboard_reader_requires_registered_gamertag_row():
    engine = _scoreboard_engine({})
    reader = ScoreboardReader(_scoreboard_cfg(), engine, stable_frames=3)
    frame = _frame(600, 1000)
    for t in (1.0, 2.0, 3.0, 4.0):
        assert reader.read(frame, "DifferentPlayer#0001", t) is None
    assert reader.last_debug.get("reason") == "gamertag_row_not_found"


def test_scoreboard_reader_drops_low_confidence_stats_and_missing_columns():
    state = {"stat_conf": 0.85}
    engine = _scoreboard_engine(state)
    reader = ScoreboardReader(_scoreboard_cfg(), engine, stable_frames=3)
    frame = _frame(600, 1000)
    for t in (1.0, 2.0, 3.0):
        assert reader.read(frame, "NeonPhantom#8821", t) is None

    # A column left of the gamertag name is invalid; scoreboard must not read stats left of name.
    cfg = _scoreboard_cfg()
    cfg["columns"] = [{"metric": "kills", "label": "KILLS", "x": 0.12, "required": True}]
    engine2 = _scoreboard_engine({"show_left_noise": False})
    reader2 = ScoreboardReader(cfg, engine2, stable_frames=3)
    for t in (1.0, 2.0, 3.0):
        assert reader2.read(frame, "NeonPhantom#8821", t) is None
    assert reader2.last_debug.get("reason") == "missing_columns"


def test_scoreboard_reader_disabled_or_missing_stats():
    cfg = _scoreboard_cfg()
    cfg["enabled"] = False
    reader = ScoreboardReader(cfg, FakeOCREngine(), stable_frames=3)
    assert reader.read(_frame(600, 1000), "NeonPhantom#8821", 1.0) is None
    engine = _scoreboard_engine({"stats": False})
    reader2 = ScoreboardReader(_scoreboard_cfg(), engine, stable_frames=3)
    for t in (1.0, 2.0, 3.0):
        assert reader2.read(_frame(600, 1000), "NeonPhantom#8821", t) is None


# ---------------------------------------------------------------------------
# Match-end detector
# ---------------------------------------------------------------------------
def _match_end_cfg() -> dict:
    return {
        "banners": [
            {
                "name": "end_banner",
                "roi": {"x": 0.2, "y": 0.2, "w": 0.6, "h": 0.2},
                "victory_texts": ["VICTORY", "WINNER"],
                "defeat_texts": ["DEFEAT"],
            }
        ],
        "final_placement": {
            "roi": {"x": 0.2, "y": 0.5, "w": 0.6, "h": 0.2},
            "regex": r"(?:PLACEMENT|PLACED|RANK)\s*#?\s*(\d+)",
            "group": 1,
        },
    }


def test_match_end_detector_requires_three_frames_and_latches_banner():
    state = {"text": "VICTORY"}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"]))
    detector = MatchEndDetector(_match_end_cfg(), engine, stable_frames=3)
    frame = _frame()
    assert detector.update(frame, 1.0) is None
    assert detector.update(frame, 2.0) is None
    signal = detector.update(frame, 3.0)
    assert signal is not None and signal["result"] == "victory" and signal["reason"] == "banner"
    assert signal["confidence"] >= 0.90
    # Latched: later defeat banner cannot flip the result.
    state["text"] = "DEFEAT"
    for t in (4.0, 5.0, 6.0, 7.0):
        assert detector.update(frame, t) is None
    assert detector.locked_signal["result"] == "victory"


def test_match_end_detector_placement_fallback_and_confidence_gate():
    state = {"text": "PLACEMENT #4", "conf": 0.80}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"], conf=state["conf"]))
    detector = MatchEndDetector(_match_end_cfg(), engine, stable_frames=3)
    frame = _frame()
    for t in range(3):
        assert detector.update(frame, float(t)) is None  # below 0.90 gate
    state["conf"] = 0.96
    assert detector.update(frame, 10.0) is None
    assert detector.update(frame, 11.0) is None
    signal = detector.update(frame, 12.0)
    assert signal is not None
    assert signal["reason"] == "final_placement" and signal["final_placement"] == 4
    assert signal["result"] == "unknown"


def test_match_end_detector_upgrades_scoreboard_signal_to_banner():
    state = {"text": "VICTORY"}
    engine = FakeOCREngine(lambda img: words_tokens(state["text"]))
    detector = MatchEndDetector(_match_end_cfg(), engine, stable_frames=3)
    reading = ScoreboardReading(
        metrics={"kills": 10}, confidence=0.96, similarity=0.99, name_text="NeonPhantom#8821",
        raw_text="NeonPhantom#8821 10", timestamp=1.0, stable=True, is_final=True,
    )
    first = detector.lock_scoreboard(reading)
    assert first is not None and first["reason"] == "final_scoreboard"
    frame = _frame()
    assert detector.update(frame, 2.0) is None
    assert detector.update(frame, 3.0) is None
    upgraded = detector.update(frame, 4.0)
    assert upgraded is not None and upgraded["reason"] == "banner" and upgraded["result"] == "victory"
    assert detector.update(frame, 5.0) is None
