"""Opt-in real EasyOCR test (downloads local models on first run).

Run explicitly with:
    RUN_REAL_OCR=1 .venv/bin/python -m pytest tests/test_real_ocr.py -s
"""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path

import cv2
import numpy as np
import pytest

from ocr_readers import (
    BannerTracker,
    CounterReader,
    EasyOCREngine,
    normalize_banner_text,
    tokens_text,
)

pytestmark = pytest.mark.skipif(
    os.environ.get("RUN_REAL_OCR") != "1" or importlib.util.find_spec("easyocr") is None,
    reason="Set RUN_REAL_OCR=1 and install easyocr to run real local OCR inference.",
)


def _synthetic_text_image(lines: list[str], width: int = 900, height: int = 240) -> np.ndarray:
    image = np.full((height, width, 3), 255, dtype=np.uint8)
    y = 90
    for line in lines:
        scale = 1.9
        thickness = 4
        (tw, th), _ = cv2.getTextSize(line, cv2.FONT_HERSHEY_DUPLEX, scale, thickness)
        cv2.putText(
            image,
            line,
            (max(10, (width - tw) // 2), y),
            cv2.FONT_HERSHEY_DUPLEX,
            scale,
            (0, 0, 0),
            thickness,
            cv2.LINE_AA,
        )
        y += int(th * 2.4)
    return image


@pytest.fixture(scope="module")
def engine():
    eng = EasyOCREngine(["en"], gpu=False)
    eng.ensure_ready()
    return eng


def test_real_easyocr_reads_banner_and_fires_after_three_frames(engine):
    image = _synthetic_text_image(["CONTRACT COMPLETE"])
    raw = engine.read(image)
    text = tokens_text(raw)
    print("EasyOCR raw tokens:", [(t.text, round(t.confidence, 3)) for t in raw])
    assert raw, "EasyOCR returned no text tokens"
    assert "CONTRACT" in normalize_banner_text(text) or "COMPLETE" in normalize_banner_text(text)

    config = {
        "label": "Contract Complete",
        "metric": "contracts_completed",
        "roi": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
        "complete_text": "CONTRACT COMPLETE",
        "ignore_texts": ["CONTRACT FAILED", "CONTRACT ACTIVE"],
        "cooldown_seconds": 15,
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": None, "invert": False},
    }
    tracker = BannerTracker("contract_complete", config, engine, confidence_gate=0.90, stable_frames=3)
    results = [tracker.read(image, float(i)) for i in range(3)]
    print("Banner reads:", [(r.reason, r.raw_text, round(r.confidence, 3)) for r in results])
    assert results[-1].event is True
    assert results[-1].matched_complete is True


def test_real_easyocr_reads_hud_number_with_confidence_gate(engine):
    # HUD counters are large high-contrast digits; small/isolated glyphs have low
    # OCR confidence and are intentionally rejected by the 0.90 gate.
    image = np.full((300, 600, 3), 255, dtype=np.uint8)
    cv2.putText(image, "15", (200, 200), cv2.FONT_HERSHEY_DUPLEX, 4.0, (0, 0, 0), 8, cv2.LINE_AA)
    raw = engine.read(image)
    print("EasyOCR number tokens:", [(t.text, round(t.confidence, 3)) for t in raw])
    assert raw
    config = {
        "metric": "kills",
        "label": "Kills",
        "roi": {"x": 0.0, "y": 0.0, "w": 1.0, "h": 1.0},
        "regex": r"(\d+)",
        "group": 1,
        "value_type": "int",
        "max_step": 25,
        "preprocess": {"upscale": 1.0, "grayscale": True, "threshold": "otsu", "invert": False},
    }
    reader = CounterReader(config, engine, confidence_gate=0.90, stable_frames=3)
    updates = [reader.read(image, float(i)) for i in range(3)]
    print("Counter updates:", updates, "attempts:", reader.last_attempt)
    assert updates[-1] is not None and updates[-1].value == 15
