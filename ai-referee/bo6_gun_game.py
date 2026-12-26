"""Black Ops 6 Gun Game HUD reader for the AI Stream Sandbox (local OCR, no API key).

The Sandbox reads a recorded Twitch VOD once with the free local OCR engine and
replays the real kills shown in the video HUD on the sandbox scoreboard, instead
of a simulated pace. Everything here is calibrated on 1280x720 Black Ops 6
"Gun Game" VODs (layout coordinates are for a 1280x720 frame and scale with the
video size):

  * Live HUD (top-left, under the minimap): two score rows. The POV player's
    own row is the yellow row; the other row has the red bar. The number left
    of each name is the player's kill count (one kill advances one weapon).
  * End screens: the VICTORY scorecard with ranked rows (the POV row is the
    yellow row) and the SCOREBOARD screen, whose bottom summary shows the POV
    player's ELIMINATIONS / DEATHS / ELIM/D RATIO.

`scan_gun_game_video(path, engine=...)` returns a JSON-friendly dict:

  {
    "tracked_player": "POV player",
    "duration_seconds": 287.9,
    "events": [{"t": 92.0, "kills": 1, "confidence": 0.97}, ...],
    "final": {"kills": 11, "at": 226.0, "source": "victory_screen", "confidence": 0.96}
             | None,
    "live": {"kills": 11, "hud_samples": 42, "reads": 21, "rejected": 1},
    "hud_samples": [{"t": 80.0, "own": 0, "own_is_top": false}, ...],
    "end_screen_samples": [...],
    "warnings": [...]
  }

The caller (clip_review.py -> POST /clip-review/sandbox-scan) adds the video id,
title and length. The frontend builds the kill timeline from `events`: at
sandbox clock T it applies every kill whose `t` has passed.

OCR noise is handled in two layers: only the POV row's tight number region is
read, and `build_live_events` enforces a monotonic counter (no decreases, no
jumps larger than JUMP_LIMIT between samples, one-sample confirmation for each
step). The final result is only accepted when it is within a small distance of
the last live HUD value, so a misread or another player's stats cannot win.
"""

from __future__ import annotations

import re
import time
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

MAX_FRAME_HEIGHT = 720
SAMPLE_SECONDS = 2.0
JUMP_LIMIT = 3
MAX_KILLS = 40
END_SCREEN_WINDOW_SECONDS = 55.0
MIN_NUMBER_CONFIDENCE = 0.30
MIN_END_NUMBER_CONFIDENCE = 0.70
# A single confident end-screen hit is enough when the value is at most this far
# above the last live HUD value; otherwise two equal hits are required.
SINGLE_HIT_MAX_STEP = 2

# --- Calibrated boxes in 1280x720 pixels: (x0, y0, x1, y1) -------------------
_HUD_TOP_NUMBER = (28, 213, 62, 233)
_HUD_BOTTOM_NUMBER = (28, 231, 62, 251)
# Highlight bar bands for the two score rows (the own row is the yellow row; the rows swap
# when the POV player takes 1st place, so each band covers its row through the shift).
_HUD_TOP_BAND = (60, 217, 140, 233)
_HUD_BOTTOM_BAND = (60, 234, 140, 250)
_VICTORY_TITLE = (470, 190, 810, 295)
_VICTORY_ROW_BANDS = ((314, 348), (356, 390), (399, 433))
_VICTORY_ROW_SPAN = (325, 925)
_VICTORY_NUMBER_X = (866, 920)
_SUMMARY_NUMBER = (636, 558, 726, 618)
_SUMMARY_LABEL = (632, 540, 734, 564)

_YELLOW_ROW_PIXELS = 8


# ---------------------------------------------------------------------------
# OCR helpers
# ---------------------------------------------------------------------------


def _tokens_digits(tokens: Iterable[Any]) -> list[tuple[str, float]]:
    out: list[tuple[str, float]] = []
    for tok in tokens or []:
        text = str(getattr(tok, "text", "") or "").strip()
        conf = float(getattr(tok, "confidence", 0.0) or 0.0)
        if not text:
            continue
        out.append((text, conf))
    return out


def read_number(
    engine: Any,
    image_bgr: Any,
    *,
    max_value: int = MAX_KILLS,
    min_confidence: float = MIN_NUMBER_CONFIDENCE,
) -> tuple[int, float] | None:
    """Read one number from a tight crop. Uses the digits-only OCR reader when the engine has one."""
    if image_bgr is None or getattr(image_bgr, "size", 0) == 0:
        return None
    reader = getattr(engine, "read_digits", None)
    tokens = reader(image_bgr) if callable(reader) else engine.read(image_bgr)
    best: tuple[int, float] | None = None
    for text, conf in _tokens_digits(tokens):
        digits = re.sub(r"\D", "", text)
        if not digits or len(digits) > 2 or conf < min_confidence:
            continue
        # Without the digits-only allowlist a token such as "S1" or "1O" can appear; reject mixed tokens.
        letters = sum(ch.isalpha() for ch in text)
        if letters > 0 and len(digits) < len(text):
            continue
        value = int(digits)
        if value < 0 or value > max_value:
            continue
        if best is None or conf > best[1] or (conf == best[1] and value > best[0]):
            best = (value, conf)
    return best


def read_text(engine: Any, image_bgr: Any) -> str:
    if image_bgr is None or getattr(image_bgr, "size", 0) == 0:
        return ""
    return " ".join(text for text, _ in _tokens_digits(engine.read(image_bgr)))


def _norm_letters(text: str) -> str:
    return re.sub(r"[^a-z]", "", text.lower())


def _title_matches(text: str) -> bool:
    plain = _norm_letters(text)
    return "victor" in plain or "defeat" in plain


def _label_matches(text: str) -> bool:
    plain = _norm_letters(text)
    if not plain:
        return False
    if "elimin" in plain or "eumin" in plain:
        return True
    return SequenceMatcher(None, plain, "eliminations").ratio() >= 0.62


def _crop(frame: Any, cv2: Any, box: tuple[int, int, int, int], scale: float) -> Any:
    h, w = frame.shape[:2]
    x0, y0, x1, y1 = box
    px0 = max(0, min(w - 1, int(round(x0 * w / 1280.0))))
    px1 = max(px0 + 1, min(w, int(round(x1 * w / 1280.0))))
    py0 = max(0, min(h - 1, int(round(y0 * h / 720.0))))
    py1 = max(py0 + 1, min(h, int(round(y1 * h / 720.0))))
    cropped = frame[py0:py1, px0:px1]
    if cropped.size == 0:
        return cropped
    up = scale * (h / 720.0)
    if abs(up - 1.0) > 0.05:
        cropped = cv2.resize(cropped, None, fx=up, fy=up, interpolation=cv2.INTER_CUBIC)
    return cropped


def _yellow_fraction(frame: Any, box: tuple[int, int, int, int]) -> float:
    """Share of the own-row yellow highlight pixels in a calibrated band (BGR frame)."""
    h, w = frame.shape[:2]
    x0, y0, x1, y1 = box
    px0 = max(0, min(w - 1, int(round(x0 * w / 1280.0))))
    px1 = max(px0 + 1, min(w, int(round(x1 * w / 1280.0))))
    py0 = max(0, min(h - 1, int(round(y0 * h / 720.0))))
    py1 = max(py0 + 1, min(h, int(round(y1 * h / 720.0))))
    region = frame[py0:py1, px0:px1].astype("int16")
    if region.size == 0:
        return 0.0
    blue, green, red = region[:, :, 0], region[:, :, 1], region[:, :, 2]
    # Saturated yellow (own row) and the dimmer olive-gold highlight of the early-match HUD.
    yellow = (red > 110) & (green > 110) & (blue < 0.8 * (red + green) / 2)
    return float(yellow.mean())


def _cyan_fraction(frame: Any, box: tuple[int, int, int, int]) -> float:
    """Share of bright cyan-blue pixels (the VICTORY title colour) in a calibrated box."""
    h, w = frame.shape[:2]
    x0, y0, x1, y1 = box
    px0 = max(0, min(w - 1, int(round(x0 * w / 1280.0))))
    px1 = max(px0 + 1, min(w, int(round(x1 * w / 1280.0))))
    py0 = max(0, min(h - 1, int(round(y0 * h / 720.0))))
    py1 = max(py0 + 1, min(h, int(round(y1 * h / 720.0))))
    region = frame[py0:py1, px0:px1].astype("int16")
    if region.size == 0:
        return 0.0
    blue, green, red = region[:, :, 0], region[:, :, 1], region[:, :, 2]
    cyan = (blue > 150) & (green > 90) & (blue - red > 90) & (green - red > 30)
    return float(cyan.mean())


def _yellow_pixels(frame: Any, x0: int, y0: int, x1: int, y1: int) -> int:
    h, w = frame.shape[:2]
    px0 = max(0, min(w - 1, int(round(x0 * w / 1280.0))))
    px1 = max(px0 + 1, min(w, int(round(x1 * w / 1280.0))))
    py0 = max(0, min(h - 1, int(round(y0 * h / 720.0))))
    py1 = max(py0 + 1, min(h, int(round(y1 * h / 720.0))))
    region = frame[py0:py1, px0:px1].astype("int16")
    if region.size == 0:
        return 0
    blue, green, red = region[:, :, 0], region[:, :, 1], region[:, :, 2]
    return int(((red > 150) & (green > 150) & (blue < 110)).sum())


# ---------------------------------------------------------------------------
# Live HUD samples + timeline
# ---------------------------------------------------------------------------


@dataclass
class HudSample:
    t: float
    own: int | None = None
    own_conf: float = 0.0
    own_is_top: bool = False
    hud_present: bool = False


@dataclass
class EndSample:
    t: float
    kind: str
    value: int | None
    confidence: float
    detail: str = ""


def read_hud_sample(frame: Any, cv2: Any, engine: Any, t: float) -> HudSample:
    """Read the live Gun Game HUD: the POV player's kill number from the yellow (own) row.

    The own row is the yellow row (the rows swap when the POV player is 1st). Only the POV
    number is read; the other row is not needed for the sandbox timeline.
    """
    top_yellow = _yellow_fraction(frame, _HUD_TOP_BAND)
    bottom_yellow = _yellow_fraction(frame, _HUD_BOTTOM_BAND)
    if max(top_yellow, bottom_yellow) < 0.05:
        return HudSample(t=t, hud_present=False)
    own_is_top = top_yellow > bottom_yellow + 0.05
    own_box = _HUD_TOP_NUMBER if own_is_top else _HUD_BOTTOM_NUMBER
    own = read_number(engine, _crop(frame, cv2, own_box, 6.0))
    return HudSample(
        t=t,
        own=own[0] if own else None,
        own_conf=own[1] if own else 0.0,
        own_is_top=own_is_top,
        hud_present=True,
    )


def build_live_events(samples: Sequence[HudSample], final_kills: int | None = None) -> dict[str, Any]:
    """Turn noisy live HUD readings into a monotonic kill timeline.

    Each step above the current level must be confirmed by the next successful
    reading (same or higher value), so a one-off misread cannot add a kill.
    Decreases and jumps above JUMP_LIMIT are rejected. When the end-screen final
    is known, an unconfirmed reading below it (confidence >= 0.65) is accepted
    because the final result proves the counter really reached that value.
    """
    reads = [s for s in samples if s.hud_present and s.own is not None]
    events: list[dict[str, Any]] = []
    level = 0
    started = False
    rejected = 0
    applied: list[tuple[int, float, float]] = []

    def emit(from_level: int, to_level: int, t: float, conf: float) -> None:
        for value in range(from_level + 1, to_level + 1):
            events.append({"t": round(float(t), 2), "kills": value, "confidence": round(float(conf), 3)})

    for i, sample in enumerate(reads):
        value = int(sample.own if sample.own is not None else -1)
        if value < 0 or value > MAX_KILLS:
            rejected += 1
            continue
        if not started:
            # First trustworthy reading: an early kill can already be on the HUD.
            if value > JUMP_LIMIT:
                rejected += 1
                continue
            started = True
            if value > level:
                emit(level, value, sample.t, sample.own_conf)
                applied.append((value, sample.t, sample.own_conf))
                level = value
            continue
        if value == level:
            continue
        if value < level:
            rejected += 1
            continue
        if value - level > JUMP_LIMIT:
            # Resync after an unreadable stretch (for example a short kill spree): accept a larger
            # jump only when the next successful reading agrees with it.
            nxt = next((later for later in reads[i + 1 :] if later.own is not None), None)
            resync = (
                nxt is not None
                and nxt.own is not None
                and value <= nxt.own <= value + 1
                and sample.own_conf >= 0.70
                and nxt.own_conf >= 0.70
            )
            if not resync:
                rejected += 1
                continue
            emit(level, value, sample.t, min(sample.own_conf, 0.9))
            applied.append((value, sample.t, sample.own_conf))
            level = value
            continue
        # A candidate step: confirm with the next successful reading, or with the end-screen
        # final result (a final above this value proves the counter really reached it).
        confirm_at = None
        for nxt in reads[i + 1 :]:
            if nxt.own is None:
                continue
            if nxt.own >= value:
                confirm_at = nxt
            break
        proven_by_final = (
            final_kills is not None
            and level < value < final_kills
            and sample.own_conf >= 0.65
        )
        if confirm_at is None and not proven_by_final:
            rejected += 1
            continue
        emit(level, value, sample.t, sample.own_conf)
        applied.append((value, sample.t, sample.own_conf))
        level = value

    return {
        "events": events,
        "level": level,
        "reads": len(reads),
        "rejected": rejected,
        "applied": applied,
    }


# ---------------------------------------------------------------------------
# End screens
# ---------------------------------------------------------------------------


def _victory_pov_row(frame: Any) -> int | None:
    best_row: int | None = None
    best_count = 0
    for index, (y0, y1) in enumerate(_VICTORY_ROW_BANDS):
        count = _yellow_pixels(frame, _VICTORY_ROW_SPAN[0], y0, _VICTORY_ROW_SPAN[1], y1)
        if count > best_count:
            best_count = count
            best_row = index
    if best_count < _YELLOW_ROW_PIXELS:
        return None
    return best_row


def read_end_sample(
    frame: Any,
    cv2: Any,
    engine: Any,
    t: float,
    *,
    live_ceiling: int | None,
    allow_victory: bool = True,
) -> EndSample | None:
    """Look for the post-match scoreboard summary or VICTORY scorecard for the POV row."""
    if live_ceiling is None:
        return None
    top = live_ceiling + JUMP_LIMIT
    # 1) Post-match scoreboard bottom summary: POV ELIMINATIONS (big number under the label).
    summary = read_number(
        engine,
        _crop(frame, cv2, _SUMMARY_NUMBER, 5.0),
        max_value=MAX_KILLS,
        min_confidence=MIN_END_NUMBER_CONFIDENCE,
    )
    if summary is not None and live_ceiling <= summary[0] <= top:
        label = read_text(engine, _crop(frame, cv2, _SUMMARY_LABEL, 4.0))
        if _label_matches(label):
            return EndSample(t=t, kind="scoreboard", value=summary[0], confidence=summary[1], detail=_norm_letters(label)[:16])
    if not allow_victory:
        return None
    # 2) VICTORY / DEFEAT scorecard: POV row is the yellow row. The title is bright cyan;
    # the colour gate skips the title OCR on ordinary gameplay and post-match frames.
    if _cyan_fraction(frame, _VICTORY_TITLE) < 0.08:
        return None
    title = read_text(engine, _crop(frame, cv2, _VICTORY_TITLE, 2.0))
    if not _title_matches(title):
        return None
    row = _victory_pov_row(frame)
    if row is None:
        return EndSample(t=t, kind="victory_title", value=None, confidence=0.0, detail="no yellow row")
    y0, y1 = _VICTORY_ROW_BANDS[row]
    number = read_number(
        engine,
        _crop(frame, cv2, (_VICTORY_NUMBER_X[0], y0 + 2, _VICTORY_NUMBER_X[1], y1 - 2), 6.0),
        max_value=MAX_KILLS,
        min_confidence=MIN_END_NUMBER_CONFIDENCE,
    )
    if number is None or not (live_ceiling <= number[0] <= top):
        return EndSample(t=t, kind="victory_row", value=None, confidence=0.0, detail=f"row={row + 1}")
    return EndSample(t=t, kind="victory_screen", value=number[0], confidence=number[1], detail=f"rank={row + 1}")


def choose_final(
    end_samples: Sequence[EndSample],
    live_ceiling: int,
) -> dict[str, Any] | None:
    """Pick the final kill count from end-screen hits (stable value, close to the last live HUD value)."""
    by_value: dict[int, list[EndSample]] = {}
    for sample in end_samples:
        if sample.value is None or sample.kind not in ("victory_screen", "scoreboard"):
            continue
        if not (live_ceiling <= sample.value <= live_ceiling + JUMP_LIMIT):
            continue
        by_value.setdefault(sample.value, []).append(sample)
    if not by_value:
        return None
    # Prefer the value with the most hits; break ties by higher confidence, then smaller step.
    def score(item: tuple[int, list[EndSample]]) -> tuple[int, float, int]:
        value, hits = item
        return (len(hits), max(h.confidence for h in hits), -(value - live_ceiling))

    value, hits = max(by_value.items(), key=score)
    hits = sorted(hits, key=lambda h: h.t)
    best = max(hits, key=lambda h: h.confidence)
    single_ok = best.confidence >= 0.90 and value <= live_ceiling + SINGLE_HIT_MAX_STEP
    if len(hits) < 2 and not single_ok:
        return None
    return {
        "kills": value,
        "at": round(float(hits[0].t), 2),
        "source": hits[0].kind,
        "confidence": round(float(best.confidence), 3),
        "detail": hits[0].detail,
    }


# ---------------------------------------------------------------------------
# Main scan
# ---------------------------------------------------------------------------


def _resize_frame(frame: Any, cv2: Any) -> Any:
    height = frame.shape[0]
    if height > MAX_FRAME_HEIGHT:
        scale = MAX_FRAME_HEIGHT / float(height)
        width = max(1, int(round(frame.shape[1] * scale)))
        frame = cv2.resize(frame, (width, MAX_FRAME_HEIGHT), interpolation=cv2.INTER_AREA)
    return frame


def _frame_at(cap: Any, cv2: Any, fps: float, frame_index: int) -> Any | None:
    """Random-access one frame by index. Twitch VOD MP4s can carry timestamp quirks, so the
    scan seeks to each sample instead of decoding every frame in order (calibrated against
    ffmpeg -ss on the reference VODs)."""
    if not cap.set(cv2.CAP_PROP_POS_FRAMES, int(frame_index)):
        return None
    ok, frame = cap.read()
    if not ok or frame is None:
        return None
    return _resize_frame(frame, cv2)


def scan_gun_game_video(
    path: str | Path,
    *,
    engine: Any,
    sample_seconds: float = SAMPLE_SECONDS,
    max_seconds: float | None = None,
    progress: Callable[[float], None] | None = None,
) -> dict[str, Any]:
    """Scan one local video file (blocking) and return the POV player's real kill timeline."""
    try:
        import cv2
    except Exception as exc:  # pragma: no cover - requires OpenCV
        raise RuntimeError(
            "The local reader needs opencv-python-headless. Run: pip install -r ai-referee/requirements.txt"
        ) from exc

    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise ValueError("Could not open this video file for local reading.")
    started = time.monotonic()
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
    if not (1.0 <= fps <= 240.0):
        fps = 30.0
    frame_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    duration = (frame_total / fps) if frame_total > 0 else None
    step_seconds = max(0.25, float(sample_seconds))
    step_frames = max(1, int(round(fps * step_seconds)))
    limit = float(max_seconds) if max_seconds is not None else duration

    hud_samples: list[HudSample] = []
    end_samples: list[EndSample] = []
    warnings: list[str] = []
    last_hud_present_t: float | None = None
    final: dict[str, Any] | None = None

    # Pass 1: live HUD samples (every 2 seconds of video, random access).
    index = 0
    while True:
        t = index * step_frames / fps
        if limit is not None and t > limit + 0.01:
            break
        frame = _frame_at(cap, cv2, fps, index * step_frames)
        if frame is None:
            break
        sample = read_hud_sample(frame, cv2, engine, t)
        if sample.hud_present:
            hud_samples.append(sample)
            # The end-screen window starts after the last readable HUD number, not after a
            # stray yellow pixel on a post-match screen.
            if sample.own is not None:
                last_hud_present_t = t
        if progress is not None and duration:
            progress(min(0.6, 0.6 * max(0.0, min(1.0, t / duration))))
        index += 1

    live = build_live_events(hud_samples)
    live_level = int(live["level"])

    # Pass 2: after the live HUD is gone, look for the VICTORY scorecard / SCOREBOARD summary
    # within END_SCREEN_WINDOW_SECONDS. Stop as soon as a final value is confirmed.
    if last_hud_present_t is not None and live_level > 0:
        try:
            window_end = last_hud_present_t + END_SCREEN_WINDOW_SECONDS
            if limit is not None:
                window_end = min(window_end, limit)
            index = int(round((last_hud_present_t + step_seconds) / step_seconds))
            while True:
                t = index * step_seconds
                if t > window_end + 0.01:
                    break
                frame = _frame_at(cap, cv2, fps, int(round(t * fps)))
                if frame is None:
                    break
                hud_again = read_hud_probe(frame)
                if not hud_again:
                    end = read_end_sample(
                        frame,
                        cv2,
                        engine,
                        t,
                        live_ceiling=live_level,
                        allow_victory=final is None,
                    )
                    if end is not None:
                        end_samples.append(end)
                        candidate = choose_final(end_samples, live_level)
                        if candidate is not None:
                            final = candidate
                            break
                if progress is not None and duration:
                    progress(min(1.0, 0.6 + 0.4 * max(0.0, min(1.0, t / duration))))
                index += 1
        finally:
            cap.release()
    else:
        cap.release()

    # Rebuild the live timeline with the final result as proof for an unconfirmed last step.
    live = build_live_events(hud_samples, final_kills=final["kills"] if final else None)
    live_events: list[dict[str, Any]] = list(live["events"])
    final_live_level = int(live["level"])
    if final is not None and final["kills"] > final_live_level:
        live_events.append(
            {
                "t": round(float(final["at"]), 2),
                "kills": final["kills"],
                "confidence": round(float(final["confidence"]), 3),
                "source": final["source"],
            }
        )
    if not live_events:
        warnings.append(
            "No live Gun Game HUD counter was readable in this video. Check that the VOD is a Black Ops 6 Gun Game POV."
        )
    elif final is None:
        warnings.append(
            "The end-screen final result was not confirmed; the last live HUD value is used instead."
        )
    return {
        "tracked_player": "POV player",
        "duration_seconds": round(float(duration), 2) if duration else None,
        "events": live_events,
        "final": final,
        "live": {
            "kills": final_live_level,
            "hud_samples": len(hud_samples),
            "reads": int(live["reads"]),
            "rejected": int(live["rejected"]),
        },
        "hud_samples": [
            {
                "t": round(float(s.t), 2),
                "own": s.own,
                "own_is_top": s.own_is_top,
            }
            for s in hud_samples
        ],
        "end_screen_samples": [
            {
                "t": round(float(s.t), 2),
                "kind": s.kind,
                "value": s.value,
                "confidence": round(float(s.confidence), 3),
                "detail": s.detail,
            }
            for s in end_samples
        ],
        "warnings": warnings,
        "elapsed_seconds": round(time.monotonic() - started, 1),
    }


def read_hud_probe(frame: Any) -> bool:
    """Cheap check (no OCR): is a yellow own-row HUD bar visible in this frame?"""
    return max(_yellow_fraction(frame, _HUD_TOP_BAND), _yellow_fraction(frame, _HUD_BOTTOM_BAND)) >= 0.05


__all__ = [
    "EndSample",
    "HudSample",
    "build_live_events",
    "choose_final",
    "read_end_sample",
    "read_hud_sample",
    "read_number",
    "read_text",
    "scan_gun_game_video",
]
