"""Module B tests — preprocessing, ring buffer, row locking, templates, pipeline."""

from __future__ import annotations

import copy
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from vision_engine import (  # noqa: E402
    AdaptiveSampler,
    BBox,
    Detection,
    FrameRingBuffer,
    OcrBlock,
    ROI,
    VisionPipeline,
    expand_detection_roi,
    find_gamertag_row,
    gamertag_similarity,
    normalize_gamertag_text,
    parse_live_value,
    parse_stat_value,
    preprocess_crop,
    read_row_columns,
    strip_clan_tags,
)
from vision_templates import (  # noqa: E402
    TIEBREAKER_DAMAGE,
    TemplateLoader,
    TemplateNotFound,
    all_bundled_template_rows,
    bundled_game_ids,
    bundled_template_rows,
    compile_patterns,
    is_vision_row,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
class FakeVisionOcr:
    """OCR fake keyed by roi_id.  Blocks are normalized to the supplied crop."""

    def __init__(self, responses: dict[str, object] | None = None) -> None:
        self.responses = dict(responses or {})
        self.calls: list[str | None] = []

    def read(self, image_bgr, roi_id=None):
        self.calls.append(roi_id)
        value = self.responses.get(roi_id)
        if callable(value):
            return list(value(image_bgr))
        return list(value or [])


class FakeDetector:
    def __init__(self, detections: list[Detection] | None = None) -> None:
        self.detections = list(detections or [])

    def detect(self, frame_bgr):
        return list(self.detections)


def make_frame(width: int = 160, height: int = 90) -> np.ndarray:
    return np.zeros((height, width, 3), dtype=np.uint8)


def roi_block(region, text: str, x: float, y: float, *, w: float = 0.05, h: float = 0.035, conf: float = 0.97) -> OcrBlock:
    """Block at frame-normalized center (x, y), converted to crop-normalized coords."""
    roi = ROI.from_dict(region)
    x1, x2 = x - w / 2.0, x + w / 2.0
    y1, y2 = y - h / 2.0, y + h / 2.0
    return OcrBlock(
        text=text,
        confidence=conf,
        bbox=BBox((x1 - roi.x) / roi.w, (y1 - roi.y) / roi.h, (x2 - roi.x) / roi.w, (y2 - roi.y) / roi.h),
    )


def table_blocks(
    region,
    gamertag: str,
    values: dict[str, object],
    *,
    y: float = 0.30,
    other: tuple[str, dict[str, object], float] | None = None,
) -> list[OcrBlock]:
    columns = {column["field"]: column for column in region["columns"]}
    blocks = [roi_block(region, gamertag, 0.17, y, w=0.16, h=0.035)]
    for field_name, text in values.items():
        column = columns[field_name]
        blocks.append(roi_block(region, str(text), float(column["x_pct"]) / 100.0, y))
    if other is not None:
        name, other_values, other_y = other
        blocks.append(roi_block(region, name, 0.17, other_y, w=0.16, h=0.035))
        for field_name, text in other_values.items():
            column = columns[field_name]
            blocks.append(roi_block(region, str(text), float(column["x_pct"]) / 100.0, other_y))
    return blocks


def banner_block(text: str) -> OcrBlock:
    return OcrBlock(text=text, confidence=0.99, bbox=BBox(0.1, 0.1, 0.8, 0.3))


def make_pipeline(game_id: str, responses: dict[str, object], *, detector=None, gamertag: str = "NovaClutch",
                  player_side: str = "left", repository=None):
    loader = TemplateLoader(repository=repository)
    loaded = loader.load(game_id)
    ocr = FakeVisionOcr(responses)
    pipeline = VisionPipeline(loaded.profile, ocr, detector, gamertag=gamertag, player_side=player_side)
    return loaded, ocr, pipeline


def region_by_role(profile, role: str) -> dict:
    if role == "summary":
        return profile.summary_regions[0]
    if role == "scoreboard":
        return profile.scoreboard_regions[0]
    if role == "scorebug":
        return profile.scorebug
    raise AssertionError(role)


class RowRepo:
    def __init__(self, rows_by_game: dict[str, list[dict]]) -> None:
        self.rows_by_game = rows_by_game

    def fetch_active_rows(self, game_id: str) -> list[dict]:
        return copy.deepcopy(self.rows_by_game.get(game_id, []))


class RaisingRepo:
    def fetch_active_rows(self, game_id: str) -> list[dict]:
        raise RuntimeError("database offline")


# ---------------------------------------------------------------------------
# Preprocessing + ring buffer + sampler
# ---------------------------------------------------------------------------
def test_preprocess_crop_upscales_2x_to_3x_grayscale_adaptive():
    frame = np.zeros((36, 64, 3), dtype=np.uint8)
    frame[8:28, 12:52] = (230, 230, 230)
    out = preprocess_crop(frame, {"scale": 3.0})
    assert out.ndim == 2 and out.dtype == np.uint8
    assert out.shape == (36 * 3, 64 * 3)
    assert set(np.unique(out).tolist()) <= {0, 255}
    out2 = preprocess_crop(frame, {"scale": 2.0})
    assert out2.shape == (36 * 2, 64 * 2)
    # Scale is clamped to the required 2x–3x range.
    assert preprocess_crop(frame, {"scale": 8.0}).shape == (36 * 3, 64 * 3)
    assert preprocess_crop(frame, {"scale": 0.5}).shape == (36 * 2, 64 * 2)
    # Default (no options) also uses 3x upscaling + adaptive threshold.
    assert preprocess_crop(frame).shape == (36 * 3, 64 * 3)
    with pytest.raises(ValueError):
        preprocess_crop(np.zeros((0, 0, 3), dtype=np.uint8))


def test_ring_buffer_capacity_15s_at_60fps_and_window_sampling():
    ring = FrameRingBuffer(fps=60, retain_seconds=15)
    assert ring.capacity == 900
    frame = np.zeros((18, 32, 3), dtype=np.uint8)
    for index in range(950):
        ring.append(frame, index / 60.0)
    assert len(ring) == 900
    assert round(ring.oldest_timestamp, 4) == round(50 / 60.0, 4)
    assert round(ring.newest_timestamp, 4) == round(949 / 60.0, 4)
    assert ring.approx_bytes > 0
    window = ring.frames_between(ring.newest_timestamp - 2.0, ring.newest_timestamp, fps=60)
    assert len(window) == 121
    assert window[0][1].shape == (18, 32, 3)
    assert window[-1][0] == pytest.approx(949 / 60.0, abs=1e-6)


def test_ring_buffer_downsamples_120fps_capture_to_60fps_window():
    ring = FrameRingBuffer(fps=60, retain_seconds=15)
    frame = np.full((18, 32, 3), 120, dtype=np.uint8)
    for index in range(241):  # 2 seconds at 120 fps
        ring.append(frame, index / 120.0)
    window = ring.frames_between(0.0, 2.0, fps=60)
    assert len(window) == 121  # 60 FPS ticks, not 241 frames
    assert window[0][0] == 0.0
    assert window[-1][0] == pytest.approx(2.0, abs=1e-9)


def test_ring_buffer_memory_budget_evicts_oldest_and_validates():
    ring = FrameRingBuffer(fps=60, retain_seconds=15, max_bytes=6000)
    frame = np.random.default_rng(7).integers(0, 255, size=(60, 120, 3), dtype=np.uint8)
    for index in range(40):
        ring.append(frame, float(index))
    assert len(ring) < 40
    assert ring.approx_bytes <= 6000 + 5000
    assert ring.newest_timestamp == 39.0
    with pytest.raises(ValueError):
        ring.append(None, 1.0)
    assert ring.frames_between(100.0, 101.0) == []


def test_adaptive_sampler_clamps_to_2_5_fps_and_rewinds_2s():
    sampler = AdaptiveSampler(3.0)
    assert sampler.normal_fps == 3.0
    assert sampler.should_sample(0.0) is True
    assert sampler.should_sample(0.2) is False
    assert sampler.should_sample(1.0 / 3.0 + 0.001) is True
    assert AdaptiveSampler(30.0).normal_fps == 5.0
    assert AdaptiveSampler(0.1).normal_fps == 2.0
    assert sampler.rewind_window(10.0) == (8.0, 10.0)
    assert sampler.burst_fps == 60.0


# ---------------------------------------------------------------------------
# Gamertag normalization + row locking (RapidFuzz)
# ---------------------------------------------------------------------------
def test_clan_tag_stripping_and_rapidfuzz_similarity():
    assert strip_clan_tags("[VNT] NovaClutch") == "NovaClutch"
    assert strip_clan_tags("[VNT][GG]  Nova_Clutch") == "Nova_Clutch"
    assert normalize_gamertag_text("[VNT] NovaClutch") == "novaclutch"
    assert normalize_gamertag_text("[VNT] NovaClutch#1234") == "novaclutch1234"
    assert gamertag_similarity("[VNT] NovaClutch", "NovaClutch") == 100.0
    assert gamertag_similarity("[OTHER] novaclutch", "NovaClutch") == 100.0
    assert gamertag_similarity("NovaCIutch", "NovaClutch") >= 85.0
    assert gamertag_similarity("NovaSlayer", "NovaClutch") < 85.0
    assert gamertag_similarity("[VNT]", "NovaClutch") == 0.0
    assert gamertag_similarity("", "NovaClutch") == 0.0


def _pixel_row_blocks(width: int, height: int, y_norm: float, gamertag: str, values: dict[str, str], columns: list[dict]):
    blocks = [
        OcrBlock.from_pixels(gamertag, 0.98, 0.10 * width, (y_norm - 0.015) * height,
                             0.26 * width, (y_norm + 0.015) * height, width, height)
    ]
    for column in columns:
        field_name = column["field"]
        if field_name not in values:
            continue
        x = float(column["x_pct"]) / 100.0 * width
        blocks.append(
            OcrBlock.from_pixels(
                values[field_name], 0.96, x - 0.02 * width, (y_norm - 0.015) * height,
                x + 0.02 * width, (y_norm + 0.015) * height, width, height,
            )
        )
    return blocks


def test_row_locking_reads_percentage_offsets_across_resolutions():
    columns = [
        {"field": "kills", "x_pct": 46.0, "parser": "int"},
        {"field": "assists", "x_pct": 61.0, "parser": "int"},
        {"field": "damage", "x_pct": 78.0, "parser": "int"},
    ]
    for width, height in [(1280, 720), (1920, 1080), (2560, 1440), (1024, 768)]:
        blocks = _pixel_row_blocks(width, height, 0.30, "[VNT] NovaClutch",
                                   {"kills": "7", "assists": "2", "damage": "1345"}, columns)
        # A different player's row sits below; it must never be read.
        blocks += _pixel_row_blocks(width, height, 0.38, "OtherPlayer",
                                    {"kills": "19", "assists": "9", "damage": "9999"}, columns)
        lock = find_gamertag_row(blocks, "NovaClutch")
        assert lock is not None, (width, height)
        assert lock.similarity == 100.0
        assert lock.observed_text == "[VNT] NovaClutch"
        values = read_row_columns(lock, columns, x_tolerance=0.035)
        assert values == {"kills": 7, "assists": 2, "damage": 1345}, (width, height, values)
        # Other row was not mixed into the locked row.
        assert all("OtherPlayer" != block.text for block in lock.row_blocks)
        assert round(lock.y_center, 2) == 0.30


def test_row_lock_handles_split_clan_tag_and_blocks_low_similarity():
    # Split OCR blocks "[VNT]" + "NovaClutch" merge into one gamertag candidate.
    blocks = [
        OcrBlock(" [VNT] ", 0.95, BBox(10 / 1280, 0.29, 70 / 1280, 0.31)),
        OcrBlock("NovaClutch", 0.97, BBox(75 / 1280, 0.29, 170 / 1280, 0.31)),
        OcrBlock("5", 0.96, BBox(46 / 100 * 1 - 0.02, 0.29, 46 / 100 * 1 + 0.02, 0.31)),
    ]
    lock = find_gamertag_row(blocks, "NovaClutch")
    assert lock is not None
    assert lock.similarity == 100.0
    assert [b.text for b in lock.row_blocks if b.text.strip() == "5"] == ["5"]
    # Below 85% similarity is rejected by default.
    low = [OcrBlock("NovaSlayer", 0.97, BBox(0.1, 0.29, 0.25, 0.31))]
    assert find_gamertag_row(low, "NovaClutch") is None
    # Boundary: the comparison is ">=".
    typo = [OcrBlock("NovaCluch", 0.97, BBox(0.1, 0.29, 0.25, 0.31))]
    score = gamertag_similarity("NovaCluch", "NovaClutch")
    assert 85.0 <= score < 100.0
    assert find_gamertag_row(typo, "NovaClutch", min_similarity=score) is not None
    assert find_gamertag_row(typo, "NovaClutch", min_similarity=score + 0.5) is None
    assert find_gamertag_row([], "NovaClutch") is None
    assert find_gamertag_row(typo, "") is None


# ---------------------------------------------------------------------------
# Parsing helpers + template catalog + loader
# ---------------------------------------------------------------------------
def test_parse_helpers():
    assert parse_stat_value("#3", "ordinal") == 3
    assert parse_stat_value("2nd", "ordinal") == 2
    assert parse_stat_value("1ST", "ordinal") == 1
    assert parse_stat_value("12", "int") == 12
    assert parse_stat_value("1,245", "int") == 1245
    assert parse_stat_value("TIER 4", "tier") == 4
    assert parse_stat_value("01:05", "clock") == "1:05"
    assert parse_stat_value("12:60", "clock") is None
    assert parse_stat_value("NovaClutch", "int") is None
    assert parse_stat_value("", "int") is None
    region = {"regex": r"(\d+)\s*KILLED|KILLED\s*(\d+)", "parser": "int"}
    assert parse_live_value(["3 KILLED"], region) == 3
    assert parse_live_value(["KILLED 12"], region) == 12
    assert parse_live_value(["NO DATA"], region) is None
    region2 = {"regex": r"(?:SQUAD|RANK)\D{0,8}(\d{1,2})", "parser": "int"}
    assert parse_live_value(["SQUAD #4"], region2) == 4


def test_template_catalog_covers_required_games_and_valid_geometry():
    required = {
        "pubg", "bf6", "warzone", "bo6", "bo7", "mw4", "cod-legacy", "fortnite",
        "r6siege", "apex", "valorant", "madden27", "nba2k27", "fc27", "cfb27",
    }
    games = set(bundled_game_ids())
    assert required <= games
    assert "counter_strike_2" in games  # CS2 template (seeded only if the game exists)

    rows = all_bundled_template_rows()
    assert len(rows) == 45
    seen: set[tuple[str, str]] = set()
    for row in rows:
        assert row["game_id"] in games
        assert row["hud_type"] in {"other", "kills", "scoreboard", "placement", "timer"}
        assert 1 <= len(row["name"]) <= 64
        assert (row["game_id"], row["hud_type"]) not in seen
        seen.add((row["game_id"], row["hud_type"]))
        assert isinstance(row["regions"], list)
        compile_patterns((row["preprocessing"] or {}).get("banners", {}).get("patterns", {}))
        for region in row["regions"]:
            role = region.get("role")
            if role != "scorebug":
                for key in ("x", "y", "w", "h"):
                    assert 0.0 <= region[key] <= 1.0, (row["game_id"], region["id"], key)
                assert region["x"] + region["w"] <= 1.0001
                assert region["y"] + region["h"] <= 1.0001
            if role in {"scoreboard", "summary"}:
                assert region["columns"], region["id"]
                for column in region["columns"]:
                    assert 0.0 < float(column["x_pct"]) < 100.0
            if role == "scorebug":
                for cfg in region["fields"].values():
                    assert 0.0 <= cfg["x"] <= 1.0 and 0.0 <= cfg["y"] <= 1.0
                    assert cfg["x"] + cfg["w"] <= 1.0001 and cfg["y"] + cfg["h"] <= 1.0001
        if row["hud_type"] == "other":
            profile = row["preprocessing"]["profile"]
            assert profile["family"]
            assert profile["summary_required"]
            banners = row["preprocessing"]["banners"]
            for pattern_list in banners["patterns"].values():
                assert pattern_list

    profiles = {gid: TemplateLoader().load(gid).profile for gid in ("pubg", "bf6", "warzone", "r6siege", "madden27")}
    assert profiles["pubg"].tiebreaker["rule"] == TIEBREAKER_DAMAGE
    assert profiles["pubg"].tiebreaker["metric"] == "damage"
    assert profiles["pubg"].tiebreaker["verify_against"] == "ai_total_damage_dealt"
    assert profiles["pubg"].is_br and profiles["pubg"].spectator_freeze
    assert profiles["warzone"].is_br and profiles["warzone"].spectator_freeze
    assert profiles["bf6"].family == "battlefield" and profiles["bf6"].is_br
    assert profiles["r6siege"].spectator_freeze and not profiles["r6siege"].is_br
    assert profiles["madden27"].family == "sports" and profiles["madden27"].scorebug is not None
    assert all(profile.banner_rois for profile in profiles.values())


def test_template_loader_database_rows_override_bundled_defaults_and_fallbacks():
    # Bundled load.
    loader = TemplateLoader()
    bundled = loader.load("pubg")
    assert bundled.source == "bundled"
    assert bundled.profile.family == "pubg"
    assert len(bundled.rows) == 3

    # Database load: staff moved the DAMAGE column from 78% to 82%.
    db_rows = bundled_template_rows("pubg")
    for row in db_rows:
        if row["hud_type"] == "placement":
            for column in row["regions"][0]["columns"]:
                if column["field"] == "damage":
                    column["x_pct"] = 82.0
    repo = RowRepo({"pubg": db_rows})
    db_loaded = TemplateLoader(repository=repo).load("pubg")
    assert db_loaded.source == "database"
    damage_col = [c for c in db_loaded.profile.summary_regions[0]["columns"] if c["field"] == "damage"][0]
    assert damage_col["x_pct"] == 82.0
    # Metadata/banner fallback survives when DB rows are vision rows.
    assert "victory" in db_loaded.profile.banner_patterns

    summary_region = region_by_role(db_loaded.profile, "summary")
    tokens = table_blocks(summary_region, "[VNT] NovaClutch",
                          {"placement": "#3", "kills": "4", "assists": "1", "damage": "1,245"})
    _, _, pipeline = make_pipeline("pubg", {"summary": tokens}, repository=repo)
    analysis = pipeline.analyze(make_frame(), mode="burst", burst_kind="end")
    assert analysis.summary == {"placement": 3, "kills": 4, "assists": 1, "damage": 1245}

    # Old offset (78%) is outside the new tolerance window (4% away), so the DB config is honored.
    old_tokens = table_blocks(bundled.profile.summary_regions[0], "[VNT] NovaClutch",
                              {"damage": "1,245"})
    ocr = FakeVisionOcr({"summary": old_tokens})
    indexed = VisionPipeline(db_loaded.profile, ocr, gamertag="NovaClutch")
    assert "damage" not in indexed.analyze(make_frame(), mode="burst", burst_kind="end").summary

    # DB error -> packaged fallback.
    fallback = TemplateLoader(repository=RaisingRepo()).load("warzone")
    assert fallback.source == "bundled_fallback"
    assert fallback.profile.family == "warzone"

    # Rows without any vision regions (e.g. only the gatekeeper gamertag template) are ignored.
    non_vision = [{
        "game_id": "pubg", "name": "hud", "hud_type": "gamertag",
        "regions": [{"id": "gamertag", "x": 0.05, "y": 0.85, "w": 0.3, "h": 0.06}],
        "preprocessing": {},
    }]
    assert not is_vision_row(non_vision[0])
    assert TemplateLoader(repository=RowRepo({"pubg": non_vision})).load("pubg").source == "bundled"

    # Aliases + unknown games.
    cs2 = loader.load("cs2")
    assert cs2.profile.game_id == "counter_strike_2"
    assert cs2.profile.family == "tactical_shooter"
    with pytest.raises(TemplateNotFound):
        loader.load("not-a-real-game")


# ---------------------------------------------------------------------------
# Pipeline per game family
# ---------------------------------------------------------------------------
def test_pubg_live_hud_and_gamertag_anchored_end_summary():
    loaded, _, pipeline = make_pipeline("pubg", {
        "live_kills": [OcrBlock("3 KILLED", 0.97, BBox(0.1, 0.1, 0.9, 0.5))],
        "live_alive": [OcrBlock("87 ALIVE", 0.97, BBox(0.1, 0.1, 0.9, 0.5))],
    })
    analysis = pipeline.analyze(make_frame(), mode="normal")
    assert analysis.live == {"kills": 3, "alive": 87}
    assert analysis.flags["end_screen"] is False
    assert analysis.trigger_burst is False

    profile = loaded.profile
    summary = region_by_role(profile, "summary")
    tokens = table_blocks(
        summary, "[VNT] NovaClutch",
        {"placement": "#3", "kills": "5", "assists": "2", "damage": "1,245"},
        other=("OtherPlayer", {"placement": "#1", "kills": "12", "assists": "4", "damage": "2,800"}, 0.40),
    )
    _, _, pipeline = make_pipeline("pubg", {
        "banner:center_banner": [banner_block("BETTER LUCK NEXT TIME")],
        "summary": tokens,
    })
    analysis = pipeline.analyze(make_frame(), mode="burst", burst_kind="end")
    assert analysis.summary == {"placement": 3, "kills": 5, "assists": 2, "damage": 1245}
    assert analysis.flags["defeat"] is True
    assert analysis.flags["end_screen"] is True
    assert analysis.outcome == "defeat"

    # A wrong gamertag on the summary screen must not extract stats.
    wrong = table_blocks(summary, "SomebodyElse", {"kills": "5"})
    _, _, wrong_pipeline = make_pipeline("pubg", {"summary": wrong})
    assert wrong_pipeline.analyze(make_frame(), mode="burst", burst_kind="end").summary == {}


def test_warzone_skull_and_crosshair_anchors_with_template_fallback():
    detections = [
        Detection("skull", 0.96, BBox(0.862, 0.112, 0.876, 0.132)),
        Detection("crosshair", 0.93, BBox(0.862, 0.175, 0.878, 0.197)),
    ]
    responses = {
        "live_kills": [OcrBlock("4", 0.96, BBox(0.1, 0.1, 0.4, 0.6))],
        "live_damage": [OcrBlock("780", 0.96, BBox(0.1, 0.1, 0.6, 0.6))],
        "live_contracts": [OcrBlock("2 CONTRACTS", 0.96, BBox(0.1, 0.1, 0.8, 0.6))],
    }
    loaded, _, anchored = make_pipeline("warzone", responses, detector=FakeDetector(detections))
    analysis = anchored.analyze(make_frame(), mode="normal")
    assert analysis.live == {"kills": 4, "damage": 780, "contracts": 2}
    assert analysis.anchors_used == {"kills": "detector", "damage": "detector"}
    assert analysis.detections == ["crosshair", "skull"]

    # Without YOLO detections the template ROI fallback is used.
    _, _, fallback = make_pipeline("warzone", responses)
    analysis2 = fallback.analyze(make_frame(), mode="normal")
    assert analysis2.live == {"kills": 4, "damage": 780, "contracts": 2}
    assert analysis2.anchors_used == {"kills": "template", "damage": "template"}

    # Anchor boxes are padded around the detection and clamped to the frame.
    roi = expand_detection_roi(detections[0], 0.05, 0.02)
    assert roi.x < detections[0].bbox.x1 and roi.x + roi.w > detections[0].bbox.x2
    assert 0.0 <= roi.x and roi.x + roi.w <= 1.0

    # Warzone post-match summary.
    profile = loaded.profile
    summary = region_by_role(profile, "summary")
    tokens = table_blocks(summary, "[VGT] NovaClutch", {"kills": "11", "damage": "1,980", "contracts": "3"})
    _, _, pipe = make_pipeline("warzone", {
        "banner:center_banner": [banner_block("AFTER-ACTION REPORT")],
        "summary": tokens,
    })
    burst = pipe.analyze(make_frame(), mode="burst", burst_kind="end")
    assert burst.summary == {"kills": 11, "damage": 1980, "contracts": 3}
    assert burst.flags["end_screen"] is True
    assert burst.flags["warmup"] is False and burst.flags["plane_infil"] is False

    # Warmup and plane-in banner text patterns are recognized.
    for text, key in (("WARMUP", "warmup"), ("PLANE IN BOUND", "plane_infil"), ("DEPLOYING", "plane_infil")):
        _, _, p = make_pipeline("warzone", {"banner:center_banner": [banner_block(text)]})
        a = p.analyze(make_frame(), mode="normal")
        assert a.flags[key] is True and a.flags["end_screen"] is False


def test_battlefield_live_hud_multiplayer_tab_and_end_of_round_scoreboard():
    loaded, _, pipeline = make_pipeline("bf6", {
        "live_kills": [OcrBlock("14 KILLS", 0.96, BBox(0.1, 0.1, 0.7, 0.5))],
        "live_damage": [OcrBlock("1250 DAMAGE", 0.96, BBox(0.1, 0.1, 0.8, 0.5))],
        "live_squad_placement": [OcrBlock("SQUAD #4", 0.96, BBox(0.1, 0.1, 0.8, 0.5))],
        "live_contracts": [OcrBlock("3 MISSIONS", 0.96, BBox(0.1, 0.1, 0.8, 0.5))],
    })
    live = pipeline.analyze(make_frame(), mode="normal")
    assert live.live == {"kills": 14, "damage": 1250, "placement": 4, "contracts": 3}

    profile = loaded.profile
    scoreboard = region_by_role(profile, "scoreboard")
    summary = region_by_role(profile, "summary")
    mid_tokens = table_blocks(scoreboard, "[BF] NovaClutch", {
        "kills": "9", "assists": "4", "revives": "2", "captures": "3", "score": "4200",
    })
    _, _, pipe = make_pipeline("bf6", {"scoreboard": mid_tokens, "probe:scoreboard": [banner_block("SCOREBOARD")]})
    normal = pipe.analyze(make_frame(), mode="normal")
    assert normal.flags["scoreboard_trigger"] is True
    assert normal.trigger_burst is True and normal.trigger_kind == "scoreboard"
    mid = pipe.analyze(make_frame(), mode="burst", burst_kind="scoreboard")
    assert mid.scoreboard == {"kills": 9, "assists": 4, "revives": 2, "captures": 3, "score": 4200}

    final_tokens = table_blocks(summary, "[BF] NovaClutch", {
        "kills": "20", "assists": "8", "revives": "5", "captures": "7", "score": "9100",
    })
    _, _, pipe2 = make_pipeline("bf6", {
        "banner:center_banner": [banner_block("ROUND WON")],
        "summary": final_tokens,
    })
    done = pipe2.analyze(make_frame(), mode="burst", burst_kind="end")
    assert done.summary == {"kills": 20, "assists": 8, "revives": 5, "captures": 7, "score": 9100}
    assert done.flags["victory"] is True and done.outcome == "victory"


def test_cod_gun_game_scoreboard_and_podium_placement_kills_weapon_tier():
    loaded, _, pipeline = make_pipeline("bo6", {})
    profile = loaded.profile
    scoreboard = region_by_role(profile, "scoreboard")
    summary = region_by_role(profile, "summary")
    assert scoreboard["columns"][0]["parser"] == "ordinal"
    tokens = table_blocks(scoreboard, "[VNT] NovaClutch", {"placement": "1st", "kills": "17", "weapon_tier": "TIER 4"})
    _, _, pipe = make_pipeline("bo6", {"scoreboard": tokens, "probe:scoreboard": [banner_block("GUN GAME")]})
    assert pipe.analyze(make_frame(), mode="normal").flags["scoreboard_trigger"] is True
    mid = pipe.analyze(make_frame(), mode="burst", burst_kind="scoreboard")
    assert mid.scoreboard == {"placement": 1, "kills": 17, "weapon_tier": 4}

    final_tokens = table_blocks(summary, "[VNT] NovaClutch", {"placement": "2nd", "kills": "21", "weapon_tier": "6"})
    _, _, pipe2 = make_pipeline("bo6", {"banner:center_banner": [banner_block("GAME OVER")], "summary": final_tokens})
    done = pipe2.analyze(make_frame(), mode="burst", burst_kind="end")
    assert done.summary == {"placement": 2, "kills": 21, "weapon_tier": 6}
    assert done.flags["end_screen"] is True and done.outcome is None


def test_fortnite_live_elims_and_end_summary_damage_placement():
    loaded, _, pipeline = make_pipeline("fortnite", {
        "live_kills": [OcrBlock("6 ELIMS", 0.97, BBox(0.1, 0.1, 0.8, 0.5))],
        "banner:center_banner": [banner_block("VICTORY ROYALE")],
    })
    normal = pipeline.analyze(make_frame(), mode="normal")
    assert normal.live == {"kills": 6}
    assert normal.flags["victory"] is True and normal.flags["end_screen"] is True
    assert normal.outcome == "victory" and normal.trigger_kind == "end"

    summary = region_by_role(loaded.profile, "summary")
    tokens = table_blocks(summary, "[FN] NovaClutch", {"placement": "5", "damage": "1,432"})
    _, _, pipe = make_pipeline("fortnite", {
        "banner:center_banner": [banner_block("BETTER LUCK NEXT TIME")],
        "summary": tokens,
    })
    done = pipe.analyze(make_frame(), mode="burst", burst_kind="end")
    assert done.summary == {"placement": 5, "damage": 1432}
    assert done.flags["defeat"] is True and done.outcome == "defeat"

    # Battle Bus / gliding counts as the BR plane-in phase for the warmup reset.
    _, _, plane = make_pipeline("fortnite", {"banner:center_banner": [banner_block("BATTLE BUS")]})
    assert plane.analyze(make_frame(), mode="normal").flags["plane_infil"] is True


def test_r6_scoreboard_kills_second_column_assists_fourth_column_victory_defeat():
    loaded, _, pipeline = make_pipeline("r6siege", {})
    profile = loaded.profile
    scoreboard = region_by_role(profile, "scoreboard")
    summary = region_by_role(profile, "summary")
    stat_columns = {c["field"]: c.get("stat_column") for c in scoreboard["columns"]}
    assert stat_columns["kills"] == 2 and stat_columns["assists"] == 4
    assert [c["stat_column"] for c in scoreboard["columns"]] == [2, 3, 4]

    mid_tokens = table_blocks(scoreboard, "[R6] NovaClutch", {"kills": "7", "deaths": "5", "assists": "3"})
    _, _, pipe = make_pipeline("r6siege", {"scoreboard": mid_tokens, "probe:scoreboard": [banner_block("SCOREBOARD")]})
    assert pipe.analyze(make_frame(), mode="normal").trigger_kind == "scoreboard"
    mid = pipe.analyze(make_frame(), mode="burst", burst_kind="scoreboard")
    assert mid.scoreboard == {"kills": 7, "deaths": 5, "assists": 3}

    final_tokens = table_blocks(summary, "[R6] NovaClutch", {"kills": "9", "deaths": "6", "assists": "4"})
    _, _, pipe2 = make_pipeline("r6siege", {
        "banner:center_banner": [banner_block("VICTORY")],
        "summary": final_tokens,
    })
    done = pipe2.analyze(make_frame(), mode="burst", burst_kind="end")
    assert done.summary == {"kills": 9, "deaths": 6, "assists": 4}
    assert done.flags["victory"] is True and done.outcome == "victory"

    _, _, defeat_pipe = make_pipeline("r6siege", {"banner:center_banner": [banner_block("DEFEAT")]})
    defeat = defeat_pipe.analyze(make_frame(), mode="normal")
    assert defeat.flags["defeat"] is True and defeat.outcome == "defeat"


def test_tactical_shooters_apex_valorant_cs2_summary():
    for game_id in ("apex", "valorant", "counter_strike_2", "cs2"):
        loaded, _, _ = make_pipeline(game_id, {})
        profile = loaded.profile
        assert profile.family == "tactical_shooter"
        assert profile.spectator_freeze is True
        summary = region_by_role(profile, "summary")
        tokens = table_blocks(summary, "[TTV] NovaClutch", {"kills": "12", "damage": "2100", "assists": "5"})
        _, _, pipe = make_pipeline(game_id, {
            "banner:center_banner": [banner_block("MATCH COMPLETE")],
            "summary": tokens,
        })
        done = pipe.analyze(make_frame(), mode="burst", burst_kind="end")
        assert done.summary == {"kills": 12, "damage": 2100, "assists": 5}, game_id
        assert done.flags["end_screen"] is True


def test_sports_scorebug_points_clock_final_banner_and_player_side():
    responses = {
        "scorebug:left_score": [OcrBlock("21", 0.98, BBox(0.1, 0.1, 0.8, 0.8))],
        "scorebug:right_score": [OcrBlock("14", 0.98, BBox(0.1, 0.1, 0.8, 0.8))],
        "scorebug:clock": [OcrBlock("1:45", 0.97, BBox(0.1, 0.1, 0.8, 0.8))],
    }
    loaded, _, left = make_pipeline("madden27", responses, player_side="left")
    normal = left.analyze(make_frame(), mode="normal")
    assert normal.live == {"points": 21, "opponent_points": 14, "clock": "1:45"}
    assert normal.flags["final_banner"] is False and normal.flags["end_screen"] is False
    assert normal.scorebug == {"left_score": 21, "right_score": 14, "clock": "1:45", "final": False}

    _, _, right = make_pipeline("madden27", responses, player_side="right")
    assert right.analyze(make_frame(), mode="normal").live == {
        "points": 14, "opponent_points": 21, "clock": "1:45",
    }

    final_responses = dict(responses)
    final_responses["scorebug:final_banner"] = [OcrBlock("FINAL", 0.98, BBox(0.1, 0.1, 0.6, 0.6))]
    loaded, _, pipe = make_pipeline("nba2k27", final_responses)
    normal = pipe.analyze(make_frame(), mode="normal")
    assert normal.flags["final_banner"] is True and normal.flags["end_screen"] is True
    assert normal.trigger_burst is True and normal.trigger_kind == "end"

    burst = pipe.analyze(make_frame(), mode="burst", burst_kind="end")
    assert burst.summary["points"] == 21 and burst.summary["opponent_points"] == 14
    assert burst.summary["clock"] == "1:45"

    # EA FC and College Football use the same sports pipeline.
    for game_id in ("fc27", "cfb27"):
        _, _, fc = make_pipeline(game_id, {"scorebug:left_score": [OcrBlock("2", 0.98, BBox(0.1, 0.1, 0.5, 0.5))],
                                          "scorebug:right_score": [OcrBlock("3", 0.98, BBox(0.1, 0.1, 0.5, 0.5))]})
        a = fc.analyze(make_frame(), mode="normal")
        assert a.live == {"points": 2, "opponent_points": 3}, game_id


def test_burst_fast_path_skips_banner_ocr_and_reuses_trigger_flags():
    loaded, _, _ = make_pipeline("fortnite", {})
    summary = region_by_role(loaded.profile, "summary")
    tokens = table_blocks(summary, "[FN] NovaClutch", {"placement": "5", "damage": "1,432"})
    _, ocr, pipe = make_pipeline("fortnite", {
        "banner:center_banner": [banner_block("BETTER LUCK NEXT TIME")],
        "summary": tokens,
    })
    calls_before = len(ocr.calls)
    burst = pipe.analyze(
        make_frame(), mode="burst", burst_kind="end", read_banners=False,
        preset_flags={"defeat": True, "end_screen": True},
    )
    assert burst.matched_banners == []
    assert burst.summary == {"placement": 5, "damage": 1432}
    assert burst.flags["defeat"] is True and burst.flags["end_screen"] is True
    assert burst.outcome == "defeat"
    new_calls = ocr.calls[calls_before:]
    assert new_calls and not any(str(call).startswith("banner:") for call in new_calls)
