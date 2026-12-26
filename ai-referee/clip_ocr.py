"""Free local OCR clip reader (no API key, no AI service).

The AI Clip Review tool gives this module one local video file. It takes frames
from that file with OpenCV and runs the project's existing local OCR readers
(``ocr_readers.py``) with the game templates in ``games_config.json``:

  * static HUD counters -> kills, placement, points ...   (CounterReader)
  * event banners       -> "CONTRACT COMPLETE" count      (BannerTracker)
  * row scoreboards     -> After-Action Report / box score (ScoreboardReader)
  * match end           -> VICTORY / DEFEAT + placement   (MatchEndDetector)

The output is a raw review dict in the same shape as a Gemini review, so the
Owner panel renders both readers in one result card. This module imports the
heavy OCR packages (numpy, OpenCV, EasyOCR) lazily, so the clip service can
still start without them and report "local reader not installed".
"""

from __future__ import annotations

import importlib.util
import json
import re
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

SERVICE_DIR = Path(__file__).resolve().parent
DEFAULT_GAMES_CONFIG = SERVICE_DIR / "games_config.json"

# Template key -> (short name shown in the Owner panel, category, detail).
# The order matches the GAME list in the Owner panel.
GAME_META: dict[str, tuple[str, str, str]] = {
    "mlb_the_show": ("MLB The Show", "sports", "baseball"),
    "nba_2k": ("NBA 2K", "sports", "basketball"),
    "madden_nfl": ("Madden NFL", "sports", "football"),
    "ea_fc_fifa": ("EA FC / FIFA", "sports", "soccer"),
    "college_football": ("College Football", "sports", "football"),
    "nhl": ("NHL", "sports", "hockey"),
    "efootball": ("eFootball", "sports", "soccer"),
    "warzone": ("Warzone", "shooter", "battle royale"),
    "fortnite": ("Fortnite", "shooter", "battle royale"),
    "apex_legends": ("Apex Legends", "shooter", "battle royale"),
    "rainbow_six_siege": ("Rainbow Six Siege", "shooter", "tactical shooter"),
    "valorant": ("Valorant", "shooter", "tactical shooter"),
    "counter_strike_2": ("Counter-Strike 2", "shooter", "tactical shooter"),
    "halo": ("Halo", "shooter", "arena shooter"),
    "rocket_league": ("Rocket League", "other", "car soccer"),
    "mario_kart": ("Mario Kart", "other", "racing"),
    "tekken": ("Tekken", "other", "fighting"),
    "street_fighter": ("Street Fighter", "other", "fighting"),
}

SPORTS_TEMPLATES = frozenset(key for key, meta in GAME_META.items() if meta[1] == "sports")
SHOOTER_TEMPLATES = frozenset(key for key, meta in GAME_META.items() if meta[1] == "shooter")
RACING_TEMPLATES = frozenset({"rocket_league", "mario_kart"})
FIGHTING_TEMPLATES = frozenset(key for key, meta in GAME_META.items() if meta[2] == "fighting")

# Names the Owner panel's game list may send for each template.
_GAME_ALIASES: dict[str, tuple[str, ...]] = {
    "mlb_the_show": ("mlb the show", "mlb the show 26", "mlb the show 25", "mlb 26", "mlb 25", "mlb", "the show"),
    "nba_2k": ("nba 2k", "nba2k", "nba 2k27", "nba 2k26", "nba 2k25", "nba 2k24", "nba 2k23"),
    "madden_nfl": ("madden nfl", "madden", "madden 27", "madden 26", "madden nfl 27", "madden nfl 26"),
    "ea_fc_fifa": ("ea fc / fifa", "ea fc", "fifa", "ea sports fc", "ea fc 27", "ea fc 26", "fifa 23", "eafc"),
    "college_football": (
        "college football",
        "ea sports college football",
        "college football 27",
        "college football 26",
        "ncaa football",
    ),
    "nhl": ("nhl", "nhl 26", "nhl 25", "ea nhl", "ea sports nhl"),
    "efootball": ("efootball", "e football", "efootball 2026", "efootball 2025", "pes", "pro evolution soccer"),
    "warzone": ("warzone", "cod warzone", "call of duty warzone", "call of duty", "cod", "warzone 2", "warzone 3", "warzone 4"),
    "fortnite": ("fortnite", "fortnite battle royale"),
    "apex_legends": ("apex legends", "apex"),
    "rainbow_six_siege": ("rainbow six siege", "rainbow 6 siege", "r6 siege", "r6s", "rainbow six", "r6"),
    "valorant": ("valorant",),
    "counter_strike_2": ("counter strike 2", "counter strike", "cs2", "cs go", "csgo", "counter strike global offensive"),
    "halo": ("halo", "halo infinite"),
    "rocket_league": ("rocket league",),
    "mario_kart": ("mario kart", "mario kart 8", "mario kart 8 deluxe", "mk8", "mk8dx", "mario kart world"),
    "tekken": ("tekken", "tekken 8", "tekken 7"),
    "street_fighter": ("street fighter", "street fighter 6", "sf6", "street fighter 5"),
}

# Per-template reading cadence (in sampled frames). Banners are read on every
# sampled frame so a short popup still gets its stable frames; slow HUD values
# and scoreboards are read less often to keep a clip review fast on a CPU.
_COUNTER_STRIDE = 2
_SCOREBOARD_STRIDE = 2
_MATCH_END_STRIDE = 3
_ACTIVE_CONTRACT_STRIDE = 4
_MAX_FRAME_HEIGHT = 720

_RUN_LOCK = threading.Lock()
_ENGINE_LOCK = threading.Lock()
_ENGINE_CACHE: dict[tuple[str, tuple[str, ...], bool], Any] = {}

_HUD_EVIDENCE_LABELS: dict[tuple[str, str], str] = {
    ("warzone", "kills"): "kills",
    ("fortnite", "kills"): "kills",
    ("fortnite", "placement"): "placement",
    ("apex_legends", "kills"): "kills",
    ("rainbow_six_siege", "round_score"): "team rounds",
    ("rainbow_six_siege", "opponent_round_score"): "opponent rounds",
    ("nba_2k", "pts"): "points",
    ("nba_2k", "pts_live"): "live points",
    ("mario_kart", "placement"): "position",
    ("tekken", "round_score"): "rounds",
    ("tekken", "opponent_round_score"): "opponent rounds",
    ("street_fighter", "round_score"): "rounds",
    ("street_fighter", "opponent_round_score"): "opponent rounds",
}


class OcrError(Exception):
    """Local reader failure mapped to the same {"detail": {error, message}} shape as ClipError."""

    def __init__(self, status_code: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


@dataclass(frozen=True)
class OcrOptions:
    backend: str = "easyocr"
    languages: str = "en"
    # None = auto-detect torch.cuda.is_available(); True/False force CUDA request / CPU.
    gpu: bool | None = None
    sample_fps: float = 2.0
    max_seconds: float = 120.0
    # Uploaded long videos: the user's start and stop times (seconds in the file).
    start_seconds: float | None = None
    end_seconds: float | None = None
    # URL segments are trimmed before OCR: add this offset to timestamps.
    time_offset_seconds: float = 0.0
    # True when only the end of a long selected part was downloaded.
    partial_segment: bool = False
    # Trimmed URL segment: stop reading after this many seconds from the file start, even when
    # the download overshoots the cut (keyframes can add a few seconds).
    read_seconds: float | None = None
    confidence_gate: float | None = None  # None -> template default (0.90)
    stable_frames: int = 2


@dataclass(frozen=True)
class TimeWindow:
    """Selected game part and the shorter part the local reader can read.

    Shared by URL downloads (cut) and uploaded files (seek/read). A selected part
    longer than max_seconds is read from its end.
    """

    read_start: float
    read_end: float
    selected_start: float
    selected_end: float
    partial_segment: bool
    whole_video: bool


@dataclass(frozen=True)
class OcrReadWindow:
    """The part of an uploaded file the local reader opens and reads."""

    seek_start: float
    read_seconds: float
    clock_start: float
    read_start: float
    read_end: float
    selected_start: float
    selected_end: float
    partial_segment: bool


@dataclass
class LocalOcrOutcome:
    raw: dict[str, Any]
    duration_seconds: float | None = None
    frames_read: int = 0
    details: dict[str, Any] = field(default_factory=dict)
    read_start_seconds: float | None = None
    read_end_seconds: float | None = None
    selected_start_seconds: float | None = None
    selected_end_seconds: float | None = None
    partial_segment: bool = False


def model_label(backend: str = "easyocr") -> str:
    return f"local-ocr:{(backend or 'easyocr').strip().lower()}"


def acquire_ocr_slot() -> None:
    """Reserve the single local OCR worker slot, or raise OcrError(429, "OCR_BUSY")."""
    if not _RUN_LOCK.acquire(blocking=False):
        raise OcrError(429, "OCR_BUSY", "The local reader is busy with another clip. Wait for it to finish and try again.")


def release_ocr_slot() -> None:
    """Release a slot taken by acquire_ocr_slot(). Safe to call after a failed acquire."""
    try:
        _RUN_LOCK.release()
    except RuntimeError:
        pass


# ---------------------------------------------------------------------------
# Availability, config and template lookup (no heavy imports)
# ---------------------------------------------------------------------------
def ocr_status(backend: str = "easyocr") -> dict[str, Any]:
    """Report whether the local OCR packages are installed, without importing them."""
    name = (backend or "easyocr").strip().lower() or "easyocr"
    required = ["numpy", "cv2", name]
    missing = [module for module in required if importlib.util.find_spec(module) is None]
    return {"ready": not missing, "backend": name, "missing": missing}


def load_games_config(path: str | Path | None = None) -> dict[str, Any]:
    target = Path(path) if path else DEFAULT_GAMES_CONFIG
    data = json.loads(target.read_text(encoding="utf-8"))
    return data if isinstance(data, dict) else {}


def ocr_games(config: dict[str, Any] | None = None) -> list[dict[str, str]]:
    """Templates that the local reader can use right now, with the panel's game names."""
    games = (config or {}).get("games") or {}
    items: list[dict[str, str]] = []
    for key, (label, _category, _detail) in GAME_META.items():
        game_cfg = games.get(key)
        if isinstance(game_cfg, dict):
            items.append({"key": key, "label": label, "game": str(game_cfg.get("display_name") or label)})
    return items


def _squash(text: str | None) -> str:
    return re.sub(r"[^a-z0-9]+", "", (text or "").lower())


def resolve_template(game_hint: str | None, config: dict[str, Any] | None = None) -> str | None:
    """Map a game name from the Owner panel (e.g. "Warzone", "NBA 2K") to a template key."""
    hint = _squash(game_hint)
    if not hint:
        return None
    games = (config if config is not None else load_games_config()).get("games") or {}
    prefixed: str | None = None
    for key, game_cfg in games.items():
        if not isinstance(game_cfg, dict):
            continue
        names = [key, str(game_cfg.get("display_name") or ""), *_GAME_ALIASES.get(key, ())]
        for alias in names:
            candidate = _squash(alias)
            if not candidate:
                continue
            if hint == candidate:
                return key
            # Version suffixes: "NBA2K26" -> nba_2k, "Madden27" -> madden_nfl, "NHL26" -> nhl.
            if prefixed is None and len(candidate) >= 3 and hint.startswith(candidate) and hint[len(candidate):].isdigit():
                prefixed = key
    return prefixed


# ---------------------------------------------------------------------------
# OCR engine (lazy, cached)
# ---------------------------------------------------------------------------
def _language_list(languages: str | list[str] | tuple[str, ...] | None) -> list[str]:
    raw = languages.split(",") if isinstance(languages, str) else list(languages or [])
    cleaned = [part.strip() for part in raw if part and part.strip()]
    return cleaned or ["en"]


def _get_engine(options: OcrOptions) -> Any:
    from ocr_readers import create_ocr_engine  # heavy imports only when OCR actually runs

    backend = (options.backend or "easyocr").strip().lower() or "easyocr"
    languages = _language_list(options.languages)
    key = (backend, tuple(languages), options.gpu)
    with _ENGINE_LOCK:
        engine = _ENGINE_CACHE.get(key)
        if engine is None:
            class _EngineSettings:
                pass

            settings = _EngineSettings()
            settings.ocr_backend = backend
            settings.languages = languages
            settings.ocr_gpu = options.gpu
            engine = create_ocr_engine(settings)
            _ENGINE_CACHE[key] = engine
    return engine


# ---------------------------------------------------------------------------
# Video frame sampling
# ---------------------------------------------------------------------------
def _clock(seconds: float) -> str:
    total = max(0, int(round(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes}:{secs:02d}"


def plan_time_window(
    duration_seconds: float | None,
    *,
    max_seconds: float,
    start_seconds: float | None,
    end_seconds: float | None,
    label: str = "video",
) -> TimeWindow | None:
    """Single owner of start/stop validation and read-window choice for URLs and uploads.

    Returns None when no start or stop time was given (read/download the video as before).
    A selected part longer than max_seconds is read from its end, so the final score,
    HUD counters and end screen are seen without reading a whole game on a CPU.
    """
    if start_seconds is None and end_seconds is None:
        return None
    if start_seconds is not None and end_seconds is not None and end_seconds <= start_seconds:
        raise OcrError(422, "INVALID_TIME_RANGE", "Stop time must be after the start time.")
    start = max(0, int(start_seconds)) if start_seconds is not None else 0
    end = int(end_seconds) if end_seconds is not None else None
    if end is not None and end <= 0:
        raise OcrError(422, "INVALID_TIME_RANGE", "Stop time must be after the start time.")
    duration_cap = max(1, int(duration_seconds + 0.5)) if duration_seconds is not None else None
    if duration_cap is not None:
        if start >= duration_cap:
            raise OcrError(
                422,
                "CLIP_START_OUT_OF_RANGE",
                f"This {label} is {_clock(duration_seconds)} long. The start time {_clock(start)} is at or past the "
                f"end. Enter a start time before {_clock(duration_seconds)}.",
            )
        if end is not None and end > duration_cap:
            raise OcrError(
                422,
                "CLIP_END_OUT_OF_RANGE",
                f"This {label} is {_clock(duration_seconds)} long. The stop time {_clock(end)} is past the end. "
                f"Enter a stop time at or before {_clock(duration_seconds)}.",
            )
    if end is None:
        read_start = float(start)
        read_end = float(min(duration_cap, start + max_seconds)) if duration_cap is not None else float(start + max_seconds)
        selected_start, selected_end = read_start, read_end
        partial = False
    else:
        selected_start, selected_end = float(start), float(end)
        if end - start > max_seconds:
            read_start, read_end = float(end - max_seconds), float(end)
            partial = True
        else:
            read_start, read_end = float(start), float(end)
            partial = False
    if read_end <= read_start:
        raise OcrError(
            422,
            "INVALID_TIME_RANGE",
            "The selected part has no video to read. Make the stop time after the start time.",
        )
    whole_video = read_start <= 0 and duration_cap is not None and read_end >= duration_cap
    return TimeWindow(
        read_start=read_start,
        read_end=read_end,
        selected_start=selected_start,
        selected_end=selected_end,
        partial_segment=partial,
        whole_video=whole_video,
    )


def _plan_ocr_window(
    duration_seconds: float | None,
    *,
    max_seconds: float,
    start_seconds: float | None,
    end_seconds: float | None,
) -> OcrReadWindow | None:
    """Uploaded file view of plan_time_window: where to seek and how long to read."""
    window = plan_time_window(
        duration_seconds,
        max_seconds=max_seconds,
        start_seconds=start_seconds,
        end_seconds=end_seconds,
    )
    if window is None:
        return None
    return OcrReadWindow(
        seek_start=window.read_start,
        read_seconds=window.read_end - window.read_start,
        clock_start=window.read_start,
        read_start=window.read_start,
        read_end=window.read_end,
        selected_start=window.selected_start,
        selected_end=window.selected_end,
        partial_segment=window.partial_segment,
    )


def _iter_sampled_frames(
    cap: Any, cv2: Any, fps: float, target_fps: float, max_seconds: float, clock_offset: float = 0.0
):
    """Yield (timestamp_seconds, frame) samples at ~target_fps, stopping after max_seconds of video.

    timestamps count from the file start plus clock_offset, so a trimmed or seeked
    segment still reports times that match the original video.
    """
    step = max(1, int(round(fps / max(0.25, target_fps))))
    index = 0
    while True:
        if index % step == 0:
            ok, frame = cap.read()
            if not ok:
                break
            local_seconds = index / fps
            if local_seconds > max_seconds + 0.01:
                break
            timestamp = clock_offset + local_seconds
            height = frame.shape[0]
            if height > _MAX_FRAME_HEIGHT:
                scale = _MAX_FRAME_HEIGHT / float(height)
                width = max(1, int(round(frame.shape[1] * scale)))
                frame = cv2.resize(frame, (width, _MAX_FRAME_HEIGHT), interpolation=cv2.INTER_AREA)
            yield timestamp, frame
        else:
            if not cap.grab():
                break
        index += 1


# ---------------------------------------------------------------------------
# OCR helpers
# ---------------------------------------------------------------------------
def _num(value: Any) -> str:
    if value is None:
        return "Not shown"
    if isinstance(value, bool):
        return str(int(value))
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() else f"{value:.2f}".rstrip("0").rstrip(".")
    return str(value)


def _join_sentence(parts: list[str]) -> str:
    if not parts:
        return ""
    if len(parts) == 1:
        return parts[0]
    return ", ".join(parts[:-1]) + " and " + parts[-1]


def _plural(count: Any, singular: str, plural: str | None = None) -> str:
    word = singular if str(count) == "1" else (plural or f"{singular}s")
    return f"{_num(count)} {word}"


def _active_contract_type(tracker: Any, active: dict[str, Any] | None, now: float, normalize: Any) -> tuple[str | None, str | None]:
    """Return (contract_type_key, active_text) from the last active contract box reading."""
    if not active:
        return None, None
    max_age = float(tracker.config.get("active_contract_max_age_seconds", 10.0))
    if now - float(active.get("timestamp", -1e9)) > max_age:
        return None, None
    text = str(active.get("text") or "")
    normalized = str(active.get("normalized") or normalize(text))
    if not normalized:
        return None, text or None
    for key, aliases in (tracker.config.get("contract_types") or {}).items():
        items = aliases if isinstance(aliases, (list, tuple)) else [aliases]
        for alias in items:
            alias_norm = normalize(str(alias))
            if alias_norm and alias_norm in normalized:
                return str(key), text
    return None, text or None


# ---------------------------------------------------------------------------
# Review builder
# ---------------------------------------------------------------------------
def _build_review(
    template_key: str,
    game_cfg: dict[str, Any],
    *,
    counters: dict[str, Any],
    banners: dict[str, Any],
    event_counts: dict[str, int],
    counter_events: dict[str, list[dict[str, Any]]],
    banner_events: list[dict[str, Any]],
    scoreboard: Any,
    scoreboard_events: list[dict[str, Any]],
    scoreboard_reading: Any,
    end_signal: dict[str, Any] | None,
    end_events: list[dict[str, Any]],
    player_name: str | None,
    frames_read: int,
    team_score_reading: Any = None,
    team_score_events: list[dict[str, Any]] | None = None,
    partial_segment: bool = False,
) -> dict[str, Any]:
    short_label, category, detail = GAME_META.get(template_key, (str(game_cfg.get("display_name") or template_key), "other", ""))
    game_name = str(game_cfg.get("display_name") or short_label)

    def counter_value(metric: str) -> Any:
        reader = counters.get(metric)
        return getattr(reader, "current", None) if reader is not None else None

    sb_metrics: dict[str, Any] = dict(scoreboard_reading.metrics) if scoreboard_reading is not None else {}
    sb_cfg = game_cfg.get("scoreboard") or {}
    has_contract_tracker = any(getattr(tracker, "metric", None) == "contracts_completed" for tracker in banners.values())
    contracts: int | None = event_counts.get("contracts_completed") if has_contract_tracker else None
    if contracts is None and has_contract_tracker and not partial_segment:
        contracts = 0

    end_placement: int | None = None
    if end_signal:
        raw_placement = end_signal.get("final_placement")
        if isinstance(raw_placement, (int, float)) and int(raw_placement) > 0:
            end_placement = int(raw_placement)

    stats: list[dict[str, str]] = []
    caveats: list[str] = []
    primary_label = "Kills"
    primary_value: Any = None
    primary_source: str | None = None
    answer = ""
    wants_placement = False
    confidence_override: float | None = None
    score_events = list(team_score_events or [])

    if template_key == "warzone":
        if counter_value("kills") is not None:
            primary_value, primary_source = counter_value("kills"), "counter"
        elif "kills" in sb_metrics:
            primary_value, primary_source = sb_metrics["kills"], "scoreboard"
        placement = end_placement
        if placement is None and "placement" in sb_metrics:
            placement = int(sb_metrics["placement"])
        deaths = sb_metrics.get("deaths")
        damage = sb_metrics.get("damage")
        wants_placement = True
        stats = [
            {"label": "Kills", "value": _num(primary_value)},
            {"label": "Placement", "value": f"#{placement}" if placement else "Not shown"},
            {"label": "Contracts", "value": _num(contracts)},
            {"label": "Deaths", "value": _num(deaths)},
            {"label": "Damage", "value": _num(damage)},
        ]
        if primary_value is not None:
            pieces = [f"You had {_plural(primary_value, 'kill')}"]
            if placement:
                pieces.append(f"finished #{placement}")
            if contracts is not None:
                pieces.append(f"completed {_plural(contracts, 'contract')}")
            answer = f"{_join_sentence(pieces)} in this clip."
        else:
            extras: list[str] = []
            if placement:
                extras.append(f"finished #{placement}")
            if contracts is not None:
                extras.append(f"completed {_plural(contracts, 'contract')}")
            answer = "Kills were not readable in this clip" + (f" ({_join_sentence(extras)})." if extras else ".")

    elif template_key == "fortnite":
        if counter_value("kills") is not None:
            primary_value, primary_source = counter_value("kills"), "counter"
        elif "kills" in sb_metrics:
            primary_value, primary_source = sb_metrics["kills"], "scoreboard"
        live_placement = counter_value("placement")
        placement = live_placement if live_placement is not None else end_placement
        if placement is None and "placement" in sb_metrics:
            placement = int(sb_metrics["placement"])
        wants_placement = True
        stats = [
            {"label": "Kills", "value": _num(primary_value)},
            {"label": "Placement", "value": f"#{int(placement)}" if placement is not None else "Not shown"},
        ]
        if primary_value is not None:
            pieces = [f"You had {_plural(primary_value, 'kill')}"]
            if placement is not None:
                pieces.append(f"placed #{int(placement)}")
            answer = f"{_join_sentence(pieces)} in this clip."
        else:
            answer = "Kills were not readable in this clip." + (
                f" Placement: #{int(placement)}." if placement is not None else ""
            )

    elif template_key in SPORTS_TEMPLATES:
        # Sports games: read the score bug, report both team scores and who won.
        primary_label = "Score"
        left_name = right_name = ""
        left_score: int | None = None
        right_score: int | None = None
        if team_score_reading is not None:
            left_name = str(getattr(team_score_reading, "left_name", "") or "").strip()
            right_name = str(getattr(team_score_reading, "right_name", "") or "").strip()
            raw_left = getattr(team_score_reading, "left_score", None)
            raw_right = getattr(team_score_reading, "right_score", None)
            if raw_left is not None and raw_right is not None:
                left_score, right_score = int(raw_left), int(raw_right)
        if left_score is not None and right_score is not None and left_name and right_name:
            primary_value = f"{left_score} – {right_score}"
            primary_source = "scoreboard"
            if left_score > right_score:
                winner = left_name
            elif right_score > left_score:
                winner = right_name
            else:
                winner = "Tie"
            stats = [
                {"label": left_name, "value": _num(left_score)},
                {"label": right_name, "value": _num(right_score)},
                {"label": "Winner", "value": winner},
            ]
            if winner == "Tie":
                answer = f"{left_name} {left_score}, {right_name} {right_score}. The game is tied."
            else:
                answer = f"{left_name} {left_score}, {right_name} {right_score}. {winner} wins."
            caveats.append(
                "Score comes from the latest clear scoreboard reading in the clip, so it may not be the final score "
                "if the clip ends before the game does."
            )
            confidence_override = 0.85
        else:
            answer = "The game score was not readable in this clip."
            caveats.append(
                "The game score was not readable in this clip. Check that the score board is in view or recalibrate "
                "the template."
            )
            confidence_override = 0.2
        # NBA 2K also keeps the tracked player's box score when a player name is given.
        if template_key == "nba_2k":
            player_pts = sb_metrics.get("pts")
            if player_pts is None:
                player_pts = counter_value("pts")
            if player_pts is None:
                player_pts = counter_value("pts_live")
            if player_pts is not None:
                stats.append({"label": "Player points", "value": _num(player_pts)})
            if sb_metrics.get("reb") is not None:
                stats.append({"label": "Rebounds", "value": _num(sb_metrics["reb"])})
            if sb_metrics.get("ast") is not None:
                stats.append({"label": "Assists", "value": _num(sb_metrics["ast"])})

    elif template_key in SHOOTER_TEMPLATES:
        # Kills / assists / deaths from the scoreboard (or kills counter); round score when shown.
        if "kills" in sb_metrics:
            primary_value, primary_source = sb_metrics["kills"], "scoreboard"
        elif counter_value("kills") is not None:
            primary_value, primary_source = counter_value("kills"), "counter"
        assists = sb_metrics.get("assists")
        deaths = sb_metrics.get("deaths")
        rounds = counter_value("round_score")
        opponent_rounds = counter_value("opponent_round_score")
        stats = [
            {"label": "Kills", "value": _num(primary_value)},
            {"label": "Assists", "value": _num(assists)},
            {"label": "Deaths", "value": _num(deaths)},
        ]
        if rounds is not None or opponent_rounds is not None or template_key == "rainbow_six_siege":
            stats += [
                {"label": "Rounds won", "value": _num(rounds)},
                {"label": "Opponent rounds", "value": _num(opponent_rounds)},
            ]
        if primary_value is not None:
            if assists is not None and deaths is not None:
                answer = (
                    f"You had {_plural(primary_value, 'kill')}, {_plural(assists, 'assist')} "
                    f"and {_plural(deaths, 'death')} in this clip."
                )
            else:
                answer = f"You had {_plural(primary_value, 'kill')} in this clip."
        elif "kills" not in sb_metrics and counter_value("kills") is None and sb_cfg.get("enabled"):
            answer = "Kills were not readable from the scoreboard in this clip."
        else:
            answer = "Kills were not readable in this clip."

    elif template_key in RACING_TEMPLATES:
        # Racing: report the player's place from the live counter, end screen or win/loss result.
        primary_label = "Place"
        live_place = counter_value("placement")
        placement_value: int | None = None
        placed_from: str | None = None
        if end_placement is not None:
            placement_value, placed_from = int(end_placement), "final"
        elif live_place is not None:
            placement_value, placed_from = int(live_place), "live"
        elif end_signal and str(end_signal.get("result") or "") in ("victory", "defeat"):
            mapped = (game_cfg.get("placement_from_result") or {}).get(str(end_signal.get("result")))
            if mapped is not None:
                placement_value, placed_from = int(mapped), "result"
        result_text = {"victory": "Win", "defeat": "Loss"}.get(str((end_signal or {}).get("result") or ""), "Not shown")
        if placement_value is not None:
            primary_value = _ordinal(placement_value)
            primary_source = "counter"
        stats = [{"label": "Place", "value": _num(primary_value)}]
        if template_key == "rocket_league" or result_text != "Not shown":
            stats.append({"label": "Result", "value": result_text})
        if placement_value is None:
            answer = "Place was not readable in this clip."
            caveats.append(
                "Place was not readable in this clip. The reader looks for a position counter or a final placement screen."
            )
            confidence_override = 0.2
        elif placed_from == "final":
            answer = f"You finished {_ordinal(placement_value)} in this clip."
            confidence_override = 0.85
        elif placed_from == "live":
            answer = f"You were in {_ordinal(placement_value)} place at the end of this clip."
            caveats.append("Place comes from the live position counter at the end of the clip; it may not be the final result.")
            confidence_override = 0.8
        else:
            answer = f"You finished {_ordinal(placement_value)} in this clip ({result_text.lower()})."
            caveats.append("Place comes from the win/loss result on the end screen.")
            confidence_override = 0.75

    elif template_key in FIGHTING_TEMPLATES:
        # Fighting games: round score from the top HUD, winner from the score or end banner.
        primary_label = "Rounds won"
        rounds = counter_value("round_score")
        opponent_rounds = counter_value("opponent_round_score")
        banner_result = str((end_signal or {}).get("result") or "")
        winner = "Not shown"
        if rounds is not None and opponent_rounds is not None:
            winner = "You" if rounds > opponent_rounds else "Opponent" if opponent_rounds > rounds else "Tie"
        elif banner_result in ("victory", "defeat"):
            winner = "You" if banner_result == "victory" else "Opponent"
        if rounds is not None:
            primary_value = rounds
            primary_source = "counter"
        stats = [
            {"label": "Rounds won", "value": _num(rounds)},
            {"label": "Opponent rounds", "value": _num(opponent_rounds)},
            {"label": "Winner", "value": winner},
        ]
        if rounds is not None and opponent_rounds is not None:
            if rounds == opponent_rounds:
                answer = f"The match is tied at {rounds} rounds each in this clip."
            elif rounds > opponent_rounds:
                answer = f"You won the match {rounds}–{opponent_rounds} in this clip."
            else:
                answer = f"You lost the match {opponent_rounds}–{rounds} in this clip."
            confidence_override = 0.85
        elif winner != "Not shown":
            answer = "You won the match in this clip." if winner == "You" else "You lost the match in this clip."
            confidence_override = 0.75
        else:
            answer = "The round score was not readable in this clip."
            caveats.append("The round score was not readable in this clip.")
            confidence_override = 0.2

    else:
        for metric, reader in counters.items():
            stats.append({"label": str(getattr(reader, "label", metric) or metric), "value": _num(getattr(reader, "current", None))})
        columns = sb_cfg.get("columns") or []
        column_labels = {str(col.get("metric")): str(col.get("label") or col.get("metric")) for col in columns}
        for metric, value in sb_metrics.items():
            stats.append({"label": column_labels.get(str(metric), str(metric).replace("_", " ").title()), "value": _num(value)})
        if has_contract_tracker:
            stats.append({"label": "Contracts", "value": _num(contracts)})
        if not stats:
            stats = [{"label": "Result", "value": "Not shown"}]
        primary_label = stats[0]["label"]
        raw_primary = stats[0]["value"]
        if raw_primary != "Not shown":
            primary_source = "scoreboard" if raw_primary in {_num(v) for v in sb_metrics.values()} else "counter"
            primary_value = raw_primary
        answer = f"{primary_label}: {stats[0]['value']}."

    # Caveats (short, about this clip).
    if partial_segment:
        caveats.append(
            "Only the end of the selected game part was read, so events earlier in it, such as contract banners, "
            "were not counted."
        )
    if primary_value is None and template_key not in (SPORTS_TEMPLATES | RACING_TEMPLATES | FIGHTING_TEMPLATES):
        caveats.append(f"The {primary_label.lower()} number was not readable in this clip.")
    if wants_placement and not _stats_has_value(stats, "Placement"):
        caveats.append("Placement comes from the end-of-match screen and was not found in this clip.")
    if sb_cfg.get("enabled"):
        if not player_name:
            caveats.append("Add the player name so the local reader can find their row on the final scoreboard.")
        elif scoreboard_reading is None:
            caveats.append("The scoreboard row for this player was not readable in this clip.")
        elif not sb_cfg.get("final_signal"):
            caveats.append("Scoreboard numbers come from the last clear scoreboard in the clip; it may be mid-match.")

    # Confidence is for the primary number.
    if confidence_override is not None:
        confidence = confidence_override
    elif primary_value is None:
        confidence = 0.2
    elif primary_source == "scoreboard":
        confidence = 0.92 if sb_cfg.get("final_signal") else 0.85
    elif primary_source == "counter":
        confidence = 0.85
    else:
        confidence = 0.6

    # Evidence: banners, final HUD counter values, scoreboard row, end signals.
    events: list[tuple[float, str]] = []
    for event in banner_events:
        note = f"{event['label']} banner seen"
        if event.get("contract_type"):
            note += f" ({event['contract_type']})"
        note += f" — {event['count']} counted"
        events.append((float(event["time"]), note))
    for metric, changes in counter_events.items():
        if not changes:
            continue
        last = changes[-1]
        label = _HUD_EVIDENCE_LABELS.get((template_key, metric)) or metric.replace("_", " ")
        events.append((float(last["time"]), f"HUD {label} counter: {_num(last['value'])}"))
    if scoreboard_events:
        last_sb = scoreboard_events[-1]
        columns = sb_cfg.get("columns") or []
        column_labels = {str(col.get("metric")): str(col.get("label") or col.get("metric")) for col in columns}
        parts_text = " · ".join(
            f"{column_labels.get(str(metric), str(metric)).upper() if len(str(column_labels.get(str(metric), metric))) <= 3 else column_labels.get(str(metric), str(metric))} {_num(value)}"
            for metric, value in last_sb["metrics"].items()
        )
        board_label = str(getattr(scoreboard, "label", "Scoreboard") or "Scoreboard")
        prefix = "Final " if last_sb.get("is_final") else ""
        events.append((float(last_sb["time"]), f"{prefix}{board_label} ({last_sb['name']}): {parts_text}"))
    for event in score_events[-1:]:
        events.append(
            (
                float(event["time"]),
                f"Scoreboard: {event['left']} {event['left_score']} – {event['right_score']} {event['right']}",
            )
        )
    for event in end_events:
        signal = event["signal"]
        reason = signal.get("reason")
        if reason == "banner":
            result_text = "Victory" if signal.get("result") == "victory" else "Defeat"
            events.append((float(event["time"]), f"{result_text} banner shown"))
        elif reason == "final_placement" and signal.get("final_placement"):
            events.append((float(event["time"]), f"Final placement card: #{int(signal['final_placement'])}"))
    events.sort(key=lambda item: item[0])
    evidence = [{"time": _clock(time), "note": note} for time, note in events[-5:]]

    caveat_text = " ".join(caveats)[:300]
    return {
        "game": game_name,
        "category": category,
        "detail": detail,
        "tracked_player": player_name or "POV player",
        "answer": answer,
        "primary": {"label": primary_label, "value": _num(primary_value)},
        "stats": stats[:8],
        "evidence": evidence,
        "confidence": confidence,
        "caveats": caveat_text,
    }


def _ordinal(value: int) -> str:
    number = int(value)
    if 11 <= (number % 100) <= 13:
        suffix = "th"
    else:
        suffix = {1: "st", 2: "nd", 3: "rd"}.get(number % 10, "th")
    return f"{number}{suffix}"


def _stats_has_value(stats: list[dict[str, str]], label: str) -> bool:
    lowered = label.lower()
    for stat in stats:
        if str(stat.get("label", "")).lower() == lowered:
            return str(stat.get("value", "")).strip().lower() not in {"", "not shown", "n/a", "—", "-"}
    return False


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------
def read_clip_with_local_ocr(
    path: str | Path,
    template_key: str,
    *,
    player_name: str | None = None,
    options: OcrOptions | None = None,
    config: dict[str, Any] | None = None,
    slot_held: bool = False,
) -> LocalOcrOutcome:
    """Read one local video file with the game template and return a raw review.

    Blocking (runs EasyOCR on CPU). Call it from a worker thread. Only one clip
    is read at a time; a second call raises OcrError(429, "OCR_BUSY"). The clip
    service reserves the slot before it downloads (slot_held=True) so a busy
    reader fails fast without downloading.
    """
    opts = options or OcrOptions()
    games_cfg = config if config is not None else load_games_config()
    game_cfg = (games_cfg.get("games") or {}).get(template_key)
    if not isinstance(game_cfg, dict):
        raise OcrError(422, "OCR_GAME_NOT_SUPPORTED", "The free local reader has no template for this game.")

    try:
        import cv2
        import ocr_readers as readers
    except Exception as exc:  # OCR packages missing
        raise OcrError(
            503,
            "OCR_NOT_INSTALLED",
            "The free local reader is not installed on this server. Run: pip install -r ai-referee/requirements.txt, then restart the service.",
        ) from exc

    if not slot_held:
        acquire_ocr_slot()
    try:
        try:
            engine = _get_engine(opts)
        except Exception as exc:
            raise OcrError(503, "OCR_UNAVAILABLE", f"The local OCR engine could not start: {str(exc)[:160]}") from exc
        try:
            engine.ensure_ready()
        except Exception as exc:
            raise OcrError(503, "OCR_UNAVAILABLE", f"The local OCR engine could not start: {str(exc)[:160]}") from exc

        defaults = games_cfg.get("defaults") or {}
        gate = float(opts.confidence_gate if opts.confidence_gate is not None else defaults.get("confidence_gate", 0.90))
        stable = max(1, int(opts.stable_frames or 1))
        default_pre = game_cfg.get("preprocess") or {}
        max_seconds = max(1.0, float(opts.max_seconds or 120.0))

        counters: dict[str, Any] = {}
        for counter_cfg in game_cfg.get("static_counters") or []:
            reader = readers.CounterReader(
                counter_cfg, engine, confidence_gate=gate, stable_frames=stable, default_preprocess=default_pre
            )
            counters[reader.metric] = reader
        banners: dict[str, Any] = {}
        for name, banner_cfg in (game_cfg.get("event_banners") or {}).items():
            banners[name] = readers.BannerTracker(
                name,
                banner_cfg,
                engine,
                confidence_gate=gate,
                stable_frames=stable,
                default_preprocess=default_pre,
                default_cooldown_seconds=float(defaults.get("banner_cooldown_seconds", 15.0)),
            )
        scoreboard = readers.ScoreboardReader(
            game_cfg.get("scoreboard") or {}, engine, confidence_gate=gate, stable_frames=stable, default_preprocess=default_pre
        )
        score_bug = readers.ScoreBugReader(
            game_cfg.get("team_score") or {}, engine, confidence_gate=gate, stable_frames=stable, default_preprocess=default_pre
        )
        match_end = readers.MatchEndDetector(
            game_cfg.get("match_end") or {}, engine, confidence_gate=gate, stable_frames=stable, default_preprocess=default_pre
        )

        cap = cv2.VideoCapture(str(path))
        if not cap.isOpened():
            raise OcrError(422, "CLIP_UNREADABLE", "Could not open this video file for local reading. Try an MP4, MOV or WebM clip.")

        counter_events: dict[str, list[dict[str, Any]]] = {}
        banner_events: list[dict[str, Any]] = []
        event_counts: dict[str, int] = {}
        scoreboard_events: list[dict[str, Any]] = []
        team_score_events: list[dict[str, Any]] = []
        end_events: list[dict[str, Any]] = []
        last_sb_sig: tuple[Any, ...] | None = None
        last_team_score_sig: tuple[Any, ...] | None = None
        team_score_reading: Any = None
        scoreboard_reading: Any = None
        end_signal: dict[str, Any] | None = None
        last_active: dict[str, dict[str, Any]] = {}
        frames_read = 0
        sample_no = 0
        ocr_errors = 0

        try:
            fps = float(cap.get(cv2.CAP_PROP_FPS) or 0.0)
            if not (1.0 <= fps <= 240.0):
                fps = 30.0
            frame_total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
            duration = (frame_total / fps) if frame_total > 0 else None
            window = _plan_ocr_window(
                duration,
                max_seconds=max_seconds,
                start_seconds=opts.start_seconds,
                end_seconds=opts.end_seconds,
            )
            clock_offset = max(0.0, float(opts.time_offset_seconds or 0.0))
            partial_segment = bool(opts.partial_segment)
            if window is not None:
                seek_seconds = window.seek_start
                clock_offset = window.clock_start
                read_limit = window.read_seconds
                partial_segment = window.partial_segment or partial_segment
                if seek_seconds > 0:
                    target_frame = int(round(seek_seconds * fps))
                    if frame_total > 0:
                        target_frame = min(max(0, frame_total - 1), target_frame)
                    if not cap.set(cv2.CAP_PROP_POS_FRAMES, target_frame):
                        raise OcrError(
                            422,
                            "CLIP_UNREADABLE",
                            "Could not jump to the start time in this video file. Try an MP4, MOV or WebM clip.",
                        )
            elif opts.read_seconds is not None:
                # Trimmed URL segment: stop at the planned end even if yt-dlp overshot the cut.
                read_limit = max(0.05, min(max_seconds, float(opts.read_seconds)))
            else:
                if duration is not None and duration > max_seconds + 0.5:
                    raise OcrError(
                        422,
                        "CLIP_TOO_LONG",
                        f"Local OCR reads up to {int(round(max_seconds))} seconds ({_clock(max_seconds)}) at a time. "
                        "Set a start time and stop time to read one game part of a long video, or paste a shorter clip.",
                    )
                read_limit = max_seconds

            for timestamp, frame in _iter_sampled_frames(
                cap, cv2, fps, float(opts.sample_fps or 2.0), read_limit, clock_offset=clock_offset
            ):
                frames_read += 1

                # 1) Static HUD counters (kills, placement, points ...).
                if sample_no % _COUNTER_STRIDE == 0:
                    for metric, reader in counters.items():
                        try:
                            update = reader.read(frame, timestamp)
                        except Exception:
                            ocr_errors += 1
                            continue
                        if update is not None and update.changed:
                            counter_events.setdefault(metric, []).append(
                                {
                                    "time": timestamp,
                                    "value": update.value,
                                    "previous": update.previous,
                                    "confidence": float(update.confidence),
                                }
                            )

                # 2) Event banners (e.g. CONTRACT COMPLETE) + active contract type.
                for name, tracker in banners.items():
                    box_cfg = tracker.config.get("active_contract_box")
                    if box_cfg and sample_no % _ACTIVE_CONTRACT_STRIDE == 0:
                        try:
                            box_reading = readers.read_active_contract_box(
                                frame,
                                box_cfg,
                                engine,
                                confidence_gate=gate,
                                preprocess=readers.merge_preprocess(default_pre, tracker.config.get("preprocess")),
                            )
                        except Exception:
                            ocr_errors += 1
                            box_reading = None
                        if box_reading:
                            last_active[name] = {**box_reading, "timestamp": timestamp}
                    try:
                        read = tracker.read(frame, timestamp)
                    except Exception:
                        ocr_errors += 1
                        continue
                    if not read.event:
                        continue
                    contract_key, active_text = _active_contract_type(
                        tracker, last_active.get(name), timestamp, readers.normalize_banner_text
                    )
                    try:
                        tracker.mark_counted(
                            timestamp,
                            raw_text=read.raw_text,
                            confidence=read.confidence,
                            contract_type=contract_key,
                            active_contract_text=active_text,
                        )
                    except Exception:
                        pass
                    metric = tracker.metric or name
                    count = event_counts.get(metric, 0) + 1
                    event_counts[metric] = count
                    banner_events.append(
                        {
                            "time": timestamp,
                            "banner": name,
                            "metric": metric,
                            "label": tracker.label,
                            "count": count,
                            "contract_type": contract_key.replace("_", " ").title() if contract_key else None,
                            "confidence": float(read.confidence),
                        }
                    )

                # 3) Row scoreboard (needs the player's name to find their row).
                if scoreboard.enabled and player_name and sample_no % _SCOREBOARD_STRIDE == 0:
                    try:
                        reading = scoreboard.read(frame, player_name, timestamp)
                    except Exception:
                        ocr_errors += 1
                        reading = None
                    if reading is not None:
                        scoreboard_reading = reading
                        if reading.is_final:
                            try:
                                match_end.lock_scoreboard(reading)
                            except Exception:
                                pass
                        signature = (tuple(sorted(reading.metrics.items())), reading.name_text, reading.is_final)
                        if signature != last_sb_sig:
                            last_sb_sig = signature
                            scoreboard_events.append(
                                {
                                    "time": timestamp,
                                    "metrics": dict(reading.metrics),
                                    "name": reading.name_text,
                                    "is_final": bool(reading.is_final),
                                    "confidence": float(reading.confidence),
                                }
                            )

                # 3b) Team score bug (sports games): last stable score and winner.
                if score_bug.enabled and sample_no % _COUNTER_STRIDE == 0:
                    try:
                        score_read = score_bug.read(frame, timestamp)
                    except Exception:
                        ocr_errors += 1
                        score_read = None
                    if score_read is not None:
                        team_score_reading = score_read
                        score_sig = score_read.signature
                        if score_sig != last_team_score_sig:
                            last_team_score_sig = score_sig
                            team_score_events.append(
                                {
                                    "time": timestamp,
                                    "left": score_read.left_name,
                                    "left_score": score_read.left_score,
                                    "right_score": score_read.right_score,
                                    "right": score_read.right_name,
                                    "confidence": float(score_read.confidence),
                                }
                            )

                # 4) Game-end banners, final placement and scoreboard end signal.
                if sample_no % _MATCH_END_STRIDE == 0:
                    before = match_end.locked_signal
                    try:
                        match_end.update(frame, timestamp)
                    except Exception:
                        ocr_errors += 1
                    after = match_end.locked_signal
                    if after is not None and after is not before:
                        end_signal = after
                        end_events.append({"time": timestamp, "signal": dict(after)})

                sample_no += 1
        finally:
            cap.release()

        if frames_read == 0:
            raise OcrError(422, "CLIP_UNREADABLE", "Could not read any video frames from this file. Try an MP4, MOV or WebM clip.")

        raw = _build_review(
            template_key,
            game_cfg,
            counters=counters,
            banners=banners,
            event_counts=event_counts,
            counter_events=counter_events,
            banner_events=banner_events,
            scoreboard=scoreboard,
            scoreboard_events=scoreboard_events,
            scoreboard_reading=scoreboard_reading,
            end_signal=end_signal,
            end_events=end_events,
            player_name=player_name,
            frames_read=frames_read,
            team_score_reading=team_score_reading,
            team_score_events=team_score_events,
            partial_segment=partial_segment,
        )
        return LocalOcrOutcome(
            raw=raw,
            duration_seconds=duration,
            frames_read=frames_read,
            read_start_seconds=window.read_start if window is not None else None,
            read_end_seconds=window.read_end if window is not None else None,
            selected_start_seconds=window.selected_start if window is not None else None,
            selected_end_seconds=window.selected_end if window is not None else None,
            partial_segment=partial_segment,
            details={
                "template": template_key,
                "ocr_errors": ocr_errors,
                "samples": sample_no,
                "banner_events": len(banner_events),
                "scoreboard_readings": len(scoreboard_events),
                "end_signal": end_signal.get("reason") if end_signal else None,
                "partial_segment": partial_segment,
            },
        )
    finally:
        if not slot_held:
            release_ocr_slot()
