#!/usr/bin/env python3
"""Calibration helper for games_config.json ROIs using local screenshots.

Examples
--------
Validate every game template (no screenshot needed):
    python calibrate.py --validate-only

Draw all ROIs for Warzone on a local screenshot and OCR each region:
    python calibrate.py --game warzone --image samples/warzone_1080p.png

Draw only (skip OCR / avoids downloading EasyOCR models):
    python calibrate.py --game fortnite --image samples/fortnite.png --no-ocr

Test a gamertag against the configured gamertag regions:
    python calibrate.py --game nba_2k --image shot.png --gamertag "NeonPhantom#8821"
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
from copy import deepcopy
from pathlib import Path
from typing import Any

import cv2
import numpy as np

from config import SERVICE_DIR, Settings
from ocr_readers import (
    ROI,
    create_ocr_engine,
    crop_and_preprocess,
    filter_tokens,
    gamertag_similarity,
    merge_preprocess,
    min_confidence,
    parse_number,
    run_ocr,
    to_bgr_for_ocr,
    tokens_text,
)

COLORS = {
    "static_counters": (255, 200, 0),      # cyan-blue
    "event_banners": (0, 220, 255),        # yellow
    "scoreboard": (255, 0, 255),           # magenta
    "team_score": (200, 255, 0),           # aqua
    "gamertag_regions": (0, 220, 0),       # green
    "match_end": (0, 0, 255),              # red
    "pre_match_hud": (180, 120, 255),      # light violet
    "active_contract_box": (0, 140, 255),  # orange
}


def _iter_regions(game_cfg: dict[str, Any]) -> list[dict[str, Any]]:
    """Yield every ROI in a game config with kind/name/config metadata."""
    regions: list[dict[str, Any]] = []

    def add(kind: str, name: str, roi: Any, extra: dict[str, Any] | None = None) -> None:
        if roi is None:
            return
        if isinstance(roi, dict) and (roi.get("w") in (0, 0.0) or roi.get("h") in (0, 0.0)):
            return
        if isinstance(roi, dict) and roi == {"x": 0, "y": 0, "w": 0, "h": 0}:
            return
        regions.append({"kind": kind, "name": name, "roi": roi, "extra": extra or {}})

    for counter in game_cfg.get("static_counters") or []:
        add("static_counters", f"counter:{counter.get('metric')}", counter.get("roi"), counter)
    for banner_name, banner in (game_cfg.get("event_banners") or {}).items():
        add("event_banners", f"banner:{banner_name}", banner.get("roi"), banner)
        add(
            "active_contract_box",
            f"active_contract:{banner_name}",
            banner.get("active_contract_box"),
            banner,
        )
    scoreboard = game_cfg.get("scoreboard") or {}
    if scoreboard.get("enabled"):
        add("scoreboard", "scoreboard", scoreboard.get("roi"), scoreboard)
    team_score = game_cfg.get("team_score") or {}
    if team_score.get("enabled"):
        add("team_score", "team_score", team_score.get("roi"), team_score)
    for region in game_cfg.get("gamertag_regions") or []:
        add("gamertag_regions", f"gamertag:{region.get('name')}", region.get("roi"), region)
    match_end = game_cfg.get("match_end") or {}
    for banner in match_end.get("banners") or []:
        add("match_end", f"end_banner:{banner.get('name')}", banner.get("roi"), banner)
    placement = match_end.get("final_placement")
    if isinstance(placement, dict):
        add("match_end", "final_placement", placement.get("roi"), placement)
    return regions


def validate_game_config(game_name: str, game_cfg: dict[str, Any]) -> list[str]:
    """Validate every ROI and reference in one game template. Returns a list of errors."""
    errors: list[str] = []
    counter_metrics = {
        str(item.get("metric")) for item in (game_cfg.get("static_counters") or []) if item.get("metric")
    }
    seen_metrics: set[str] = set()
    for counter in game_cfg.get("static_counters") or []:
        metric = counter.get("metric")
        if not metric:
            errors.append(f"{game_name}: static counter missing 'metric'")
            continue
        if metric in seen_metrics:
            errors.append(f"{game_name}: duplicate static counter metric {metric!r}")
        seen_metrics.add(str(metric))
        if "roi" not in counter:
            errors.append(f"{game_name}: counter {metric} missing roi")
    for banner_name, banner in (game_cfg.get("event_banners") or {}).items():
        if not banner.get("roi"):
            errors.append(f"{game_name}: banner {banner_name} missing roi")
        if not banner.get("complete_text"):
            errors.append(f"{game_name}: banner {banner_name} missing complete_text")
        if banner.get("metric"):
            seen_metrics.add(str(banner["metric"]))
    scoreboard = game_cfg.get("scoreboard") or {}
    if scoreboard.get("enabled") and not scoreboard.get("columns"):
        errors.append(f"{game_name}: scoreboard enabled without columns")
    pre = game_cfg.get("pre_match_hud") or {}
    for metric in pre.get("required_metrics") or []:
        if metric not in counter_metrics:
            errors.append(f"{game_name}: pre_match_hud metric {metric!r} is not a static counter")
    regions = _iter_regions(game_cfg)
    if not regions:
        errors.append(f"{game_name}: no ROIs found")
    for region in regions:
        try:
            ROI.from_dict(region["roi"])
        except Exception as exc:
            errors.append(f"{game_name}: {region['name']} invalid ROI: {exc}")
    if not game_cfg.get("match_end"):
        errors.append(f"{game_name}: missing match_end configuration")
    return errors


def draw_regions(image: np.ndarray, regions: list[dict[str, Any]]) -> np.ndarray:
    canvas = image.copy()
    height, width = canvas.shape[:2]
    for region in regions:
        try:
            x1, y1, x2, y2 = ROI.from_dict(region["roi"]).to_pixels(width, height)
        except Exception:
            continue
        color = COLORS.get(region["kind"], (255, 255, 255))
        cv2.rectangle(canvas, (x1, y1), (x2, y2), color, 2)
        label = f"{region['kind']}:{region['name']}"[:60]
        text_y = max(16, y1 - 6)
        cv2.putText(canvas, label, (x1, text_y), cv2.FONT_HERSHEY_SIMPLEX, 0.48, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(canvas, label, (x1, text_y), cv2.FONT_HERSHEY_SIMPLEX, 0.48, color, 1, cv2.LINE_AA)
    legend = "ROIs - cyan:counters yellow:banners magenta:scoreboard aqua:team_score green:gamertags red:match_end orange:contract_box"
    cv2.putText(canvas, legend, (8, height - 10), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (0, 0, 0), 3, cv2.LINE_AA)
    cv2.putText(canvas, legend, (8, height - 10), cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1, cv2.LINE_AA)
    return canvas


def _ocr_region(
    engine: Any,
    frame: np.ndarray,
    region: dict[str, Any],
    settings: Settings,
    game_cfg: dict[str, Any],
    *,
    need_confirmation: bool = False,
) -> dict[str, Any]:
    default_preprocess = game_cfg.get("preprocess") or {}
    cfg = region.get("extra") or {}
    preproc = merge_preprocess(default_preprocess, cfg.get("preprocess"))
    try:
        processed = crop_and_preprocess(frame, ROI.from_dict(region["roi"]), preproc)
        raw_tokens = run_ocr(engine, to_bgr_for_ocr(processed))
        kept = filter_tokens(raw_tokens, settings.ocr_confidence_gate)
        text = tokens_text(kept)
        raw_text = tokens_text(raw_tokens)
        info: dict[str, Any] = {
            "text": text,
            "raw_text": raw_text,
            "confidence": round(min_confidence(kept), 4) if kept else 0.0,
            "max_confidence": round(max((t.confidence for t in kept), default=0.0), 4),
            "kept_tokens": len(kept),
            "total_tokens": len(raw_tokens),
        }
        if region["kind"] == "static_counters":
            info["parsed_value"] = parse_number(
                text,
                cfg.get("regex", r"-?\d+(?:\.\d+)?"),
                int(cfg.get("group", 1)),
                str(cfg.get("value_type", "int")),
            )
        if region["kind"] == "event_banners":
            info["expected_banner"] = cfg.get("complete_text")
            info["ignored_texts"] = cfg.get("ignore_texts", [])
        return info
    except Exception as exc:
        return {"error": str(exc), "text": "", "confidence": 0.0}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Draw and OCR normalized game ROIs from games_config.json on a local screenshot."
    )
    parser.add_argument("--game", help="Game key from games_config.json (e.g. warzone, fortnite, rainbow_six_siege, nba_2k)")
    parser.add_argument("--image", help="Path to a local screenshot (1080p/720p/4K, 16:9 recommended)")
    parser.add_argument("--config", default=str(SERVICE_DIR / "games_config.json"), help="Path to games_config.json")
    parser.add_argument("--output", default="calibration_output", help="Directory for the annotated screenshot")
    parser.add_argument("--gamertag", help="Optional gamertag to compare against gamertag regions")
    parser.add_argument("--no-ocr", action="store_true", help="Only draw ROI overlays; do not run OCR")
    parser.add_argument("--no-draw", action="store_true", help="Run OCR/validation without writing an annotated image")
    parser.add_argument("--json", action="store_true", help="Print machine-readable JSON results")
    parser.add_argument("--validate-only", action="store_true", help="Validate all game configs and exit")
    parser.add_argument("--ocr-backend", choices=["easyocr", "paddleocr"], help="Override OCR_BACKEND")
    parser.add_argument("--languages", help="Comma-separated OCR languages (default from env, usually 'en')")
    parser.add_argument("--gpu", action="store_true", help="Enable GPU OCR")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    config_path = Path(args.config).expanduser()
    if not config_path.is_file():
        print(f"ERROR: config not found: {config_path}", file=sys.stderr)
        return 2
    try:
        config = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"ERROR: invalid JSON in {config_path}: {exc}", file=sys.stderr)
        return 2
    games = config.get("games") or {}
    if not isinstance(games, dict) or not games:
        print("ERROR: games_config.json has no 'games' object", file=sys.stderr)
        return 2

    if args.validate_only:
        all_errors: list[str] = []
        summary = {}
        for name, game_cfg in games.items():
            errors = validate_game_config(name, game_cfg)
            all_errors.extend(errors)
            regions = _iter_regions(game_cfg)
            summary[name] = {
                "display_name": game_cfg.get("display_name"),
                "regions": len(regions),
                "roi_valid": len(regions),
                "errors": errors,
            }
        if args.json:
            print(json.dumps({"valid": not all_errors, "games": summary}, indent=2))
        else:
            for name, item in summary.items():
                status = "OK" if not item["errors"] else f"{len(item['errors'])} error(s)"
                print(f"{name}: {status} ({item['regions']} ROIs)")
                for error in item["errors"]:
                    print(f"  - {error}")
            print("All game templates valid." if not all_errors else "Validation failed.")
        return 0 if not all_errors else 1

    if not args.game:
        print("ERROR: --game is required (or use --validate-only)", file=sys.stderr)
        return 2
    game_name = args.game.strip().lower()
    if game_name not in games:
        print(f"ERROR: unknown game {args.game!r}. Available: {', '.join(sorted(games))}", file=sys.stderr)
        return 2
    game_cfg = games[game_name]
    errors = validate_game_config(game_name, game_cfg)
    if errors:
        print("Config validation errors:", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 1

    regions = _iter_regions(game_cfg)
    report: dict[str, Any] = {
        "game": game_name,
        "config": str(config_path.resolve()),
        "regions": [{"kind": r["kind"], "name": r["name"], "roi": ROI.from_dict(r["roi"]).as_dict()} for r in regions],
    }

    if not args.image:
        if args.json:
            print(json.dumps(report, indent=2))
        else:
            print(f"{game_name}: {len(regions)} ROIs are valid. Pass --image <screenshot> to draw and OCR them.")
        return 0

    image_path = Path(args.image).expanduser()
    if not image_path.is_file():
        print(f"ERROR: image not found: {image_path}", file=sys.stderr)
        return 2
    image = cv2.imread(str(image_path), cv2.IMREAD_COLOR)
    if image is None:
        print(f"ERROR: could not read image: {image_path}", file=sys.stderr)
        return 2
    height, width = image.shape[:2]
    report["image"] = {"path": str(image_path.resolve()), "width": width, "height": height}
    annotated_path = None
    if not args.no_draw:
        out_dir = Path(args.output).expanduser()
        out_dir.mkdir(parents=True, exist_ok=True)
        annotated = draw_regions(image, regions)
        annotated_path = out_dir / f"{game_name}_{image_path.stem}_rois.jpg"
        cv2.imwrite(str(annotated_path), annotated, [int(cv2.IMWRITE_JPEG_QUALITY), 90])
        report["annotated_image"] = str(annotated_path.resolve())

    if not args.no_ocr:
        settings = Settings.from_env()
        if args.ocr_backend:
            settings.ocr_backend = args.ocr_backend
        if args.languages:
            settings.ocr_languages = args.languages
        if args.gpu:
            settings.ocr_gpu = True
        try:
            engine = create_ocr_engine(settings)
            engine.ensure_ready()
        except Exception as exc:
            print(f"ERROR: could not initialize local OCR backend: {exc}", file=sys.stderr)
            print("Hint: install requirements-dev.txt (EasyOCR + PyTorch). Use --no-ocr to draw only.", file=sys.stderr)
            return 1
        readings: list[dict[str, Any]] = []
        for region in regions:
            reading = _ocr_region(engine, image, region, settings, game_cfg)
            reading["kind"] = region["kind"]
            reading["name"] = region["name"]
            if args.gamertag and region["kind"] == "gamertag_regions":
                text_for_match = reading.get("raw_text") or reading.get("text") or ""
                reading["gamertag_similarity"] = round(
                    gamertag_similarity(str(text_for_match), args.gamertag), 4
                )
            readings.append(reading)
        report["ocr"] = {
            "backend": settings.ocr_backend,
            "confidence_gate": settings.ocr_confidence_gate,
            "readings": readings,
        }
    elif args.gamertag:
        report["gamertag_hint"] = "Pass without --no-ocr to compare OCR text against --gamertag."

    if args.json:
        print(json.dumps(report, indent=2, default=str))
    else:
        print(f"Game: {game_name} ({game_cfg.get('display_name', game_name)})")
        print(f"Image: {image_path} ({width}x{height})")
        if annotated_path:
            print(f"Annotated overlay: {annotated_path.resolve()}")
        if "ocr" in report:
            print("\nOCR readings (tokens below the confidence gate are dropped):")
            for reading in report["ocr"]["readings"]:
                if "error" in reading:
                    print(f"  [{reading['kind']}] {reading['name']}: ERROR {reading['error']}")
                    continue
                line = (
                    f"  [{reading['kind']}] {reading['name']}: "
                    f"text={reading['text']!r} conf={reading['confidence']} "
                    f"({reading['kept_tokens']}/{reading['total_tokens']} tokens kept)"
                )
                if "parsed_value" in reading:
                    line += f" parsed={reading['parsed_value']}"
                if "gamertag_similarity" in reading:
                    line += f" gamertag_similarity={reading['gamertag_similarity']}"
                print(line)
                if reading.get("raw_text") and reading["raw_text"] != reading["text"]:
                    print(f"      raw (before gate): {reading['raw_text']!r}")
        else:
            print(f"\n{len(regions)} ROIs drawn. Re-run without --no-ocr to test OCR text readings.")
        print("\nTip: edit ROI values in games_config.json, then re-run this script until each region reads cleanly.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
