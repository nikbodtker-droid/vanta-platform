"""Module B — OCR template catalog, dynamic loader and compiled game profiles.

The bounding-box templates are stored in ``public.game_ocr_templates`` (created by
``20261225000001_ai_referee_pipeline.sql`` and seeded by
``20261225000003_ai_vision_templates.sql``).  At runtime the worker reads the
active rows for a game through :class:`TemplateLoader`; the catalog in this file
is only the packaged default used for seeding and as an offline fallback.

Templates are mapped to *existing* game ids from ``public.games_config`` and
never change a game, a format or a scoring rule.

Row layout (one active row per ``game_id`` + ``hud_type``):

* ``other``       — profile metadata + banner ROIs / text patterns
* ``kills``       — live HUD counters (kills, damage, alive, contracts, ...)
* ``scoreboard``  — mid-match scoreboard table (row-locked by gamertag)
* ``placement``   — end-of-match summary / placement table (row-locked)
* ``timer``       — sports scorebug (scores, clock, FINAL banner)

Every region carries normalized coordinates (0.0–1.0 of the frame) so the same
template works at 720p, 1080p, 1440p and stretched 4:3 captures.
"""

from __future__ import annotations

import copy
import json
import logging
import re
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Protocol

logger = logging.getLogger(__name__)

# Confidence used by Part 3's standard Battle Games Damage Tie-Breaker.
TIEBREAKER_DAMAGE = "TIEBREAKER_DAMAGE"

# Some configured games use a short id while the legacy games_config key differs.
GAME_ALIASES: dict[str, str] = {
    "cs2": "counter_strike_2",
    "counter-strike-2": "counter_strike_2",
}

HUD_TYPES = ("other", "kills", "scoreboard", "placement", "timer")

# Cumulative stats that must never decrease mid-match (Module C).
CUMULATIVE_FIELDS = frozenset(
    {
        "kills",
        "eliminations",
        "damage",
        "assists",
        "contracts",
        "revives",
        "captures",
        "score",
        "points",
        "opponent_points",
        "deaths",
    }
)

DEFAULT_FIELD_RANGES: dict[str, list[float]] = {
    "placement": [1, 100],
    "alive": [0, 100],
    "kills": [0, 9999],
    "damage": [0, 999999],
    "assists": [0, 9999],
    "contracts": [0, 999],
    "revives": [0, 9999],
    "captures": [0, 9999],
    "score": [0, 9999999],
    "points": [0, 500],
    "opponent_points": [0, 500],
    "deaths": [0, 9999],
    "weapon_tier": [1, 50],
}

DEFAULT_MAX_RATES: dict[str, float] = {
    "kills": 2.0,
    "eliminations": 2.0,
    "damage": 600.0,
    "assists": 2.0,
    "contracts": 1.0,
    "revives": 2.0,
    "captures": 2.0,
    "score": 1500.0,
    "points": 15.0,
    "opponent_points": 15.0,
    "deaths": 2.0,
}

# ---------------------------------------------------------------------------
# Region / banner building blocks
# ---------------------------------------------------------------------------
LIVE_PRE = {"scale": 3.0, "threshold": "adaptive"}
TABLE_PRE = {"scale": 2.0, "threshold": "adaptive"}
BANNER_PRE = {"scale": 2.0, "threshold": "adaptive"}
SCOREBUG_PRE = {"scale": 3.0, "threshold": "adaptive"}

STANDARD_BANNER_ROIS: list[dict[str, Any]] = [
    {"id": "top_banner", "x": 0.16, "y": 0.02, "w": 0.68, "h": 0.16, "preprocess": BANNER_PRE},
    {"id": "center_banner", "x": 0.18, "y": 0.28, "w": 0.64, "h": 0.42, "preprocess": BANNER_PRE},
    {"id": "bottom_banner", "x": 0.16, "y": 0.78, "w": 0.68, "h": 0.18, "preprocess": BANNER_PRE},
]

STANDARD_SPECTATING = [
    r"\bSPECTATING\b",
    r"\bYOU\s+ARE\s+SPECTATING\b",
    r"\bSPECTATE\b",
    r"\bSPECTATOR\b",
]
STANDARD_MAIN_MENU = [r"\bMAIN\s+MENU\b", r"\bQUIT\s+TO\s+MAIN\s+MENU\b"]
STANDARD_LOBBY = [r"\bLOBBY\b", r"\bRETURN\s+TO\s+LOBBY\b", r"\bBACK\s+TO\s+LOBBY\b"]
STANDARD_WARMUP = [r"\bWARMUP\b", r"\bPRE[\s-]?GAME\b", r"\bWAITING\s+FOR\s+PLAYERS\b"]
STANDARD_PLANE = [
    r"\bINFILTRAT(?:E|ING)\b",
    r"\bDEPLOYING\b",
    r"\bDEPLOYMENT\b",
    r"\bPRESS\s+(?:SPACE|F)\s+TO\s+DEPLOY\b",
    r"\bDROP\s+ZONE\b",
    r"\bIN\s+FLIGHT\b",
    r"\bPLANE\b",
]
FORTNITE_PLANE = [r"\bBATTLE\s+BUS\b", r"\bDEPLOYING\b", r"\bSKYDIV(?:E|ING)\b", r"\bGLIDING\b"]


def _banners(
    *,
    victory: Iterable[str] = (),
    defeat: Iterable[str] = (),
    end_screen: Iterable[str] = (),
    spectating: Iterable[str] = STANDARD_SPECTATING,
    final_banner: Iterable[str] = (),
    warmup: Iterable[str] = (),
    plane_infil: Iterable[str] = (),
    main_menu: Iterable[str] = STANDARD_MAIN_MENU,
    lobby: Iterable[str] = STANDARD_LOBBY,
    rois: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    patterns: dict[str, list[str]] = {
        "victory": list(victory),
        "defeat": list(defeat),
        "end_screen": list(end_screen),
        "spectating": list(spectating),
        "final_banner": list(final_banner),
        "warmup": list(warmup),
        "plane_infil": list(plane_infil),
        "main_menu": list(main_menu),
        "lobby": list(lobby),
    }
    return {
        "rois": copy.deepcopy(rois if rois is not None else STANDARD_BANNER_ROIS),
        "patterns": {key: value for key, value in patterns.items() if value},
    }


def _live(
    region_id: str,
    field_name: str,
    *,
    x: float,
    y: float,
    w: float,
    h: float,
    regex: str,
    label: str = "",
    anchor: str | None = None,
    anchor_pad: list[float] | None = None,
) -> dict[str, Any]:
    region: dict[str, Any] = {
        "id": region_id,
        "role": "live",
        "field": field_name,
        "x": x,
        "y": y,
        "w": w,
        "h": h,
        "regex": regex,
        "parser": "int",
        "preprocess": dict(LIVE_PRE),
    }
    if label:
        region["label"] = label
    if anchor:
        region["anchor"] = anchor
        region["anchor_pad"] = anchor_pad or [0.05, 0.02]
    return region


def _table(
    region_id: str,
    role: str,
    *,
    x: float,
    y: float,
    w: float,
    h: float,
    columns: list[dict[str, Any]],
    final: bool,
    probe: dict[str, Any] | None = None,
    row_locked: bool = True,
) -> dict[str, Any]:
    region: dict[str, Any] = {
        "id": region_id,
        "role": role,
        "final": final,
        "row_locked": row_locked,
        "x": x,
        "y": y,
        "w": w,
        "h": h,
        "columns": columns,
        "preprocess": dict(TABLE_PRE),
    }
    if probe:
        region["probe"] = probe
    return region


def _col(
    field_name: str,
    label: str,
    x_pct: float,
    *,
    parser: str = "int",
    required: bool = False,
    stat_column: int | None = None,
) -> dict[str, Any]:
    column: dict[str, Any] = {
        "field": field_name,
        "label": label,
        "x_pct": x_pct,
        "parser": parser,
        "required": required,
    }
    if stat_column is not None:
        column["stat_column"] = stat_column
    return column


def _row(
    game_id: str,
    hud_type: str,
    regions: list[dict[str, Any]],
    *,
    preprocessing: dict[str, Any] | None = None,
    match_patterns: list[str] | None = None,
    notes: str = "",
) -> dict[str, Any]:
    return {
        "game_id": game_id,
        # One row per (game_id, hud_type); names must differ because
        # game_ocr_templates has unique (game_id, name, version).
        "name": f"{game_id}-vision-{hud_type}-v1",
        "version": 1,
        "hud_type": hud_type,
        "frame_width": 1920,
        "frame_height": 1080,
        "regions": regions,
        "preprocessing": preprocessing or {},
        "match_patterns": match_patterns or [],
        "ocr_engine": "paddleocr",
        "is_active": True,
        "notes": notes,
    }


def _profile(game_id: str, meta: dict[str, Any], banners: dict[str, Any]) -> dict[str, Any]:
    return _row(
        game_id,
        "other",
        [],
        preprocessing={"profile": meta, "banners": banners},
        match_patterns=list(meta.get("match_patterns", [])),
        notes=meta.get("notes", "VANTA vision profile metadata and banner OCR settings."),
    )


# ---------------------------------------------------------------------------
# Game builders
# ---------------------------------------------------------------------------
CATALOG: dict[str, list[dict[str, Any]]] = {}


def _register(game_id: str, rows: list[dict[str, Any]]) -> None:
    CATALOG[game_id] = rows


def _register_br_clone(game_id: str, base_game: str, *, label: str) -> None:
    """Clone a shooter template for a sibling configured game (same HUD family)."""
    rows = copy.deepcopy(CATALOG[base_game])
    for row in rows:
        row["game_id"] = game_id
        row["name"] = f"{game_id}-vision-{row.get('hud_type', 'other')}-v1"
        profile = (row.get("preprocessing") or {}).get("profile")
        if isinstance(profile, dict):
            profile["game_label"] = label
            profile["sibling_of"] = base_game
    _register(game_id, rows)


def _build_pubg() -> None:
    game_id = "pubg"
    live = [
        _live(
            "live_kills", "kills", x=0.865, y=0.035, w=0.125, h=0.07,
            regex=r"(\d+)\s*KILLED|KILLED\s*(\d+)", label="KILLED",
        ),
        _live(
            "live_alive", "alive", x=0.77, y=0.035, w=0.105, h=0.07,
            regex=r"(\d+)\s*ALIVE|ALIVE\s*(\d+)", label="ALIVE",
        ),
    ]
    summary = _table(
        "summary", "summary", x=0.06, y=0.18, w=0.88, h=0.64, final=True,
        columns=[
            _col("placement", "#", 24.0, parser="ordinal", required=True),
            _col("kills", "KILLS", 46.0, required=True),
            _col("assists", "ASSISTS", 61.0, required=True),
            _col("damage", "DAMAGE", 78.0, required=True),
        ],
    )
    banners = _banners(
        victory=[r"\bWINNER\s+WINNER\s+CHICKEN\s+DINNER\b"],
        defeat=[r"\bBETTER\s+LUCK\s+NEXT\s+TIME\b"],
        end_screen=[r"\bMATCH\s+SUMMARY\b", r"\bFINAL\s+PLACEMENT\b"],
        spectating=STANDARD_SPECTATING,
        warmup=STANDARD_WARMUP,
        plane_infil=STANDARD_PLANE,
    )
    meta = {
        "family": "pubg",
        "game_label": "PUBG: Battlegrounds",
        "is_br": True,
        "spectator_freeze": True,
        "tiebreaker": {
            "rule": TIEBREAKER_DAMAGE,
            "metric": "damage",
            "trigger": "equal_kills",
            "verify_against": "ai_total_damage_dealt",
            "blind_submission_required": True,
        },
        "summary_required": ["placement", "kills", "assists", "damage"],
        "max_rates": {"kills": 2.0, "damage": 700.0, "assists": 2.0},
        "field_ranges": {"placement": [1, 100], "alive": [0, 100]},
        "match_patterns": ["winner winner chicken dinner", "better luck next time"],
        "notes": "PUBG: live [Number] KILLED / [Alive] ALIVE, end summary anchored to gamertag; ties route to TIEBREAKER_DAMAGE in Part 3.",
    }
    _register(
        game_id,
        [
            _row(game_id, "kills", live, notes="PUBG live HUD counters (top-right KILLED and ALIVE)."),
            _row(game_id, "placement", [summary], notes="PUBG end-of-match summary row-locked on the player's gamertag."),
            _profile(game_id, meta, banners),
        ],
    )


def _build_battlefield() -> None:
    game_id = "bf6"
    live = [
        _live("live_kills", "kills", x=0.86, y=0.03, w=0.12, h=0.065,
              regex=r"(\d+)\s*KILLS?|KILLS?\s*(\d+)", label="KILLS"),
        _live("live_damage", "damage", x=0.86, y=0.10, w=0.12, h=0.06,
              regex=r"(\d+)\s*DAMAGE|DAMAGE\s*(\d+)", label="DAMAGE"),
        _live("live_squad_placement", "placement", x=0.86, y=0.17, w=0.12, h=0.06,
              regex=r"(?:SQUAD|PLACE|PLACEMENT|RANK)\D{0,8}(\d{1,2})", label="SQUAD"),
        _live("live_contracts", "contracts", x=0.72, y=0.03, w=0.12, h=0.06,
              regex=r"(\d+)\s*(?:CONTRACTS?|MISSIONS?)|(?:CONTRACTS?|MISSIONS?)\s*(\d+)", label="CONTRACTS"),
    ]
    table_columns = [
        _col("kills", "K", 56.0, required=True, stat_column=2),
        _col("assists", "A", 63.0, required=True, stat_column=3),
        _col("revives", "REV", 70.0, required=True),
        _col("captures", "CAP", 77.0, required=True),
        _col("score", "SCORE", 85.0, required=True),
    ]
    scoreboard = _table(
        "scoreboard", "scoreboard", x=0.10, y=0.20, w=0.80, h=0.56, final=False,
        columns=copy.deepcopy(table_columns),
        probe={"x": 0.10, "y": 0.14, "w": 0.80, "h": 0.08,
               "patterns": [r"\bSCOREBOARD\b", r"\bMULTIPLAYER\b", r"\bTAB\b"]},
    )
    summary = _table(
        "summary", "summary", x=0.10, y=0.20, w=0.80, h=0.56, final=True,
        columns=copy.deepcopy(table_columns),
    )
    banners = _banners(
        victory=[r"\bVICTORY\b", r"\bROUND\s+WON\b", r"\bMATCH\s+WON\b"],
        defeat=[r"\bDEFEAT\b", r"\bROUND\s+LOST\b", r"\bMATCH\s+LOST\b"],
        end_screen=[r"\bEND\s+OF\s+ROUND\b", r"\bROUND\s+OVER\b", r"\bMATCH\s+OVER\b"],
        warmup=STANDARD_WARMUP,
        plane_infil=STANDARD_PLANE,
    )
    meta = {
        "family": "battlefield",
        "game_label": "Battlefield 6: Redsec (Battlefield + Battlefield BR)",
        "is_br": True,
        "spectator_freeze": True,
        "summary_required": ["kills", "assists", "revives", "captures", "score"],
        "max_rates": {"kills": 2.0, "damage": 700.0, "assists": 2.0, "revives": 2.0, "captures": 2.0, "score": 1500.0},
        "field_ranges": {"placement": [1, 100], "score": [0, 9999999]},
        "match_patterns": ["end of round", "victory", "defeat"],
        "notes": "Battlefield live HUD (Kills, Damage, Squad Placement, Contracts/Missions) and multiplayer tab / end-of-round scoreboard anchored to gamertag.",
    }
    _register(
        game_id,
        [
            _row(game_id, "kills", live, notes="Battlefield live HUD counters."),
            _row(game_id, "scoreboard", [scoreboard], notes="Battlefield multiplayer Tab scoreboard (mid-match)."),
            _row(game_id, "placement", [summary], notes="Battlefield end-of-round scoreboard."),
            _profile(game_id, meta, banners),
        ],
    )


def _build_warzone() -> None:
    game_id = "warzone"
    live = [
        _live("live_kills", "kills", x=0.86, y=0.11, w=0.07, h=0.05, regex=r"(\d+)",
              label="KILLS", anchor="skull", anchor_pad=[0.055, 0.022]),
        _live("live_damage", "damage", x=0.86, y=0.18, w=0.09, h=0.05, regex=r"(\d+)",
              label="DAMAGE", anchor="crosshair", anchor_pad=[0.06, 0.024]),
        _live("live_contracts", "contracts", x=0.80, y=0.25, w=0.14, h=0.05,
              regex=r"(\d+)\s*CONTRACTS?|CONTRACTS?\s*(\d+)", label="CONTRACTS"),
    ]
    summary = _table(
        "summary", "summary", x=0.06, y=0.18, w=0.88, h=0.64, final=True,
        columns=[
            _col("kills", "KILLS", 42.0, required=True),
            _col("damage", "DAMAGE", 58.0, required=True),
            _col("contracts", "CONTRACTS", 72.0, required=True),
        ],
    )
    banners = _banners(
        victory=[r"\bVICTORY\b"],
        defeat=[r"\bDEFEAT\b"],
        end_screen=[r"\bAFTER[\s-]+ACTION\s+REPORT\b", r"\bMATCH\s+COMPLETE\b"],
        warmup=[r"\bWARMUP\b", r"\bWAITING\s+FOR\s+PLAYERS\b", r"\bPRE[\s-]?GAME\b"],
        plane_infil=STANDARD_PLANE + [r"\bPLANE\s+IN\s+BOUND\b"],
    )
    meta = {
        "family": "warzone",
        "game_label": "Call of Duty: Warzone",
        "is_br": True,
        "spectator_freeze": True,
        "summary_required": ["kills", "damage", "contracts"],
        "max_rates": {"kills": 2.0, "damage": 700.0, "contracts": 1.0},
        "field_ranges": {"placement": [1, 150], "alive": [0, 150]},
        "match_patterns": ["after-action report", "victory", "defeat"],
        "notes": "Warzone: skull-anchored kills, crosshair-anchored damage, contracts completed, After-Action Report summary; pre-game warmup kills are cleared by the one-time WARMUP -> PLANE_INFIL reset.",
    }
    _register(
        game_id,
        [
            _row(game_id, "kills", live, notes="Warzone live HUD with YOLO anchors (skull = kills, crosshair = damage)."),
            _row(game_id, "placement", [summary], notes="Warzone After-Action Report row-locked on the player's gamertag."),
            _profile(game_id, meta, banners),
        ],
    )


def _build_cod_mp() -> None:
    base_meta = {
        "family": "cod_mp",
        "is_br": False,
        "spectator_freeze": False,
        "summary_required": ["placement", "kills"],
        "max_rates": {"kills": 3.0, "assists": 2.0, "deaths": 3.0},
        "field_ranges": {"placement": [1, 24], "weapon_tier": [1, 50]},
        "match_patterns": ["game over", "victory", "defeat"],
    }
    for game_id, label in (
        ("bo6", "Call of Duty: Black Ops 6 (Multiplayer & Gun Game)"),
        ("bo7", "Call of Duty: Black Ops 7 (Multiplayer & Gun Game)"),
        ("mw4", "Call of Duty: Modern Warfare 4 (Multiplayer & Gun Game)"),
        ("cod-legacy", "Call of Duty: Legacy Multiplayer & Gun Game"),
    ):
        columns = [
            _col("placement", "RANK", 30.0, parser="ordinal", required=True),
            _col("kills", "KILLS", 52.0, required=True),
            _col("weapon_tier", "TIER", 66.0, parser="tier"),
        ]
        scoreboard = _table(
            "scoreboard", "scoreboard", x=0.12, y=0.2, w=0.76, h=0.56, final=False,
            columns=copy.deepcopy(columns),
            probe={"x": 0.12, "y": 0.13, "w": 0.76, "h": 0.08,
                   "patterns": [r"\bSCOREBOARD\b", r"\bLEADERBOARD\b", r"\bGUN\s*GAME\b"]},
        )
        summary = _table(
            "summary", "summary", x=0.12, y=0.2, w=0.76, h=0.56, final=True,
            columns=copy.deepcopy(columns),
        )
        banners = _banners(
            victory=[r"\bVICTORY\b", r"\bWINNER\b"],
            defeat=[r"\bDEFEAT\b"],
            end_screen=[r"\bGAME\s+OVER\b", r"\bMATCH\s+COMPLETE\b", r"\bWINNING\s+KILL\b", r"\bPODIUM\b"],
            spectating=[],
        )
        meta = {
            **copy.deepcopy(base_meta),
            "game_label": label,
            "notes": "CoD Multiplayer / Gun Game: Tab scoreboard and final podium anchored to gamertag (leaderboard placement, kills, weapon tier).",
        }
        _register(
            game_id,
            [
                _row(game_id, "scoreboard", [scoreboard], notes="CoD mid-match scoreboard."),
                _row(game_id, "placement", [summary], notes="CoD final podium / leaderboard screen."),
                _profile(game_id, meta, banners),
            ],
        )


def _build_fortnite() -> None:
    game_id = "fortnite"
    live = [
        _live("live_kills", "kills", x=0.855, y=0.85, w=0.10, h=0.07,
              regex=r"(\d+)\s*ELIMS?|ELIMS?\s*(\d+)", label="ELIMS"),
    ]
    summary = _table(
        "summary", "summary", x=0.08, y=0.18, w=0.84, h=0.62, final=True,
        columns=[
            _col("placement", "#", 34.0, parser="ordinal", required=True),
            _col("damage", "DAMAGE", 58.0, required=True),
        ],
    )
    banners = _banners(
        victory=[r"\bVICTORY\s+ROYALE\b", r"\bVICTORY\b"],
        defeat=[r"\bBETTER\s+LUCK\s+NEXT\s+TIME\b", r"\bELIMINATED\b"],
        end_screen=[r"\bMATCH\s+SUMMARY\b", r"\bFINAL\s+PLACEMENT\b"],
        warmup=STANDARD_WARMUP,
        plane_infil=FORTNITE_PLANE,
    )
    meta = {
        "family": "fortnite",
        "game_label": "Fortnite",
        "is_br": True,
        "spectator_freeze": True,
        "summary_required": ["placement", "damage"],
        "max_rates": {"kills": 2.0, "damage": 600.0},
        "field_ranges": {"placement": [1, 100], "alive": [0, 100]},
        "match_patterns": ["victory royale", "eliminated", "better luck next time"],
        "notes": "Fortnite live eliminations and end-of-match / eliminated summary (Total Damage Dealt + Placement) anchored to gamertag.",
    }
    _register(
        game_id,
        [
            _row(game_id, "kills", live, notes="Fortnite live elimination counter."),
            _row(game_id, "placement", [summary], notes="Fortnite end-of-match / eliminated summary."),
            _profile(game_id, meta, banners),
        ],
    )


def _build_r6() -> None:
    game_id = "r6siege"
    columns = [
        _col("kills", "K", 60.0, required=True, stat_column=2),
        _col("deaths", "D", 68.0, stat_column=3),
        _col("assists", "A", 76.0, required=True, stat_column=4),
    ]
    scoreboard = _table(
        "scoreboard", "scoreboard", x=0.10, y=0.20, w=0.80, h=0.56, final=False,
        columns=copy.deepcopy(columns),
        probe={"x": 0.10, "y": 0.13, "w": 0.80, "h": 0.08, "patterns": [r"\bSCOREBOARD\b"]},
    )
    summary = _table(
        "summary", "summary", x=0.10, y=0.20, w=0.80, h=0.56, final=True,
        columns=copy.deepcopy(columns),
    )
    banners = _banners(
        victory=[r"\bVICTORY\b"],
        defeat=[r"\bDEFEAT\b"],
        end_screen=[r"\bMATCH\s+OVER\b"],
    )
    meta = {
        "family": "r6",
        "game_label": "Rainbow Six Siege",
        "is_br": False,
        "spectator_freeze": True,
        "summary_required": ["kills", "assists"],
        "max_rates": {"kills": 2.0, "assists": 2.0, "deaths": 2.0},
        "field_ranges": {"placement": [1, 10]},
        "match_patterns": ["victory", "defeat"],
        "notes": "Rainbow Six Siege scoreboard anchored to gamertag: Kills = 2nd stat column, Assists = 4th stat column; Win/Loss from the VICTORY/DEFEAT banner.",
    }
    _register(
        game_id,
        [
            _row(game_id, "scoreboard", [scoreboard], notes="R6 scoreboard (can be opened mid-match; does not end the match)."),
            _row(game_id, "placement", [summary], notes="R6 final scoreboard shown with the Victory/Defeat screen."),
            _profile(game_id, meta, banners),
        ],
    )


def _build_tactical() -> None:
    for game_id, label in (
        ("apex", "Apex Legends"),
        ("valorant", "Valorant"),
        ("counter_strike_2", "Counter-Strike 2"),
    ):
        columns = [
            _col("kills", "K", 56.0, required=True),
            _col("damage", "DMG", 64.0, required=True),
            _col("assists", "A", 72.0, required=True),
        ]
        scoreboard = _table(
            "scoreboard", "scoreboard", x=0.10, y=0.20, w=0.80, h=0.56, final=False,
            columns=copy.deepcopy(columns),
            probe={"x": 0.10, "y": 0.13, "w": 0.80, "h": 0.08, "patterns": [r"\bSCOREBOARD\b"]},
        )
        summary = _table(
            "summary", "summary", x=0.10, y=0.20, w=0.80, h=0.56, final=True,
            columns=copy.deepcopy(columns),
        )
        banners = _banners(
            victory=[r"\bVICTORY\b", r"\bWINNER\b", r"\bROUND\s+WON\b", r"\bCHAMPION\b"],
            defeat=[r"\bDEFEAT\b", r"\bROUND\s+LOST\b", r"\bLOSS\b"],
            end_screen=[r"\bMATCH\s+COMPLETE\b", r"\bGAME\s+OVER\b", r"\bMATCH\s+OVER\b"],
        )
        meta = {
            "family": "tactical_shooter",
            "game_label": label,
            "is_br": False,
            "spectator_freeze": True,
            "summary_required": ["kills", "damage", "assists"],
            "max_rates": {"kills": 2.0, "damage": 600.0, "assists": 2.0},
            "field_ranges": {"placement": [1, 30]},
            "match_patterns": ["victory", "defeat", "match complete"],
            "notes": f"{label}: scoreboard + end-of-match summary anchored to gamertag (Kills, Damage, Assists).",
        }
        _register(
            game_id,
            [
                _row(game_id, "scoreboard", [scoreboard], notes=f"{label} mid-match scoreboard."),
                _row(game_id, "placement", [summary], notes=f"{label} end-of-match summary."),
                _profile(game_id, meta, banners),
            ],
        )


def _build_sports() -> None:
    specs = {
        "madden27": {
            "label": "Madden NFL 27",
            "left": [0.30, 0.02, 0.045, 0.055],
            "right": [0.655, 0.02, 0.045, 0.055],
            "clock": [0.47, 0.02, 0.06, 0.055],
            "final": [0.40, 0.13, 0.20, 0.07],
        },
        "cfb27": {
            "label": "EA Sports College Football 27",
            "left": [0.30, 0.02, 0.045, 0.055],
            "right": [0.655, 0.02, 0.045, 0.055],
            "clock": [0.47, 0.02, 0.06, 0.055],
            "final": [0.40, 0.13, 0.20, 0.07],
        },
        "nba2k27": {
            "label": "NBA 2K27",
            "left": [0.36, 0.84, 0.05, 0.06],
            "right": [0.59, 0.84, 0.05, 0.06],
            "clock": [0.47, 0.84, 0.06, 0.06],
            "final": [0.40, 0.78, 0.20, 0.06],
        },
        "fc27": {
            "label": "EA SPORTS FC 27",
            "left": [0.43, 0.03, 0.035, 0.05],
            "right": [0.545, 0.03, 0.035, 0.05],
            "clock": [0.475, 0.03, 0.05, 0.05],
            "final": [0.38, 0.13, 0.24, 0.08],
        },
    }
    final_patterns = [r"\bFINAL\b", r"\bFINAL\s+SCORE\b", r"\bEND\s+OF\s+GAME\b"]
    for game_id, spec in specs.items():
        def box(values: list[float], **extra: Any) -> dict[str, Any]:
            return {"x": values[0], "y": values[1], "w": values[2], "h": values[3], **extra}

        scorebug = {
            "id": "scorebug",
            "role": "scorebug",
            "preprocess": dict(SCOREBUG_PRE),
            "fields": {
                "left_score": box(spec["left"], parser="int"),
                "right_score": box(spec["right"], parser="int"),
                "clock": box(spec["clock"], parser="clock"),
                "final_banner": box(spec["final"], parser="text", patterns=final_patterns),
            },
        }
        banner_rois = [
            {"id": "top_banner", "x": 0.20, "y": 0.0, "w": 0.60, "h": 0.16, "preprocess": BANNER_PRE},
            {"id": "center_banner", "x": 0.20, "y": 0.28, "w": 0.60, "h": 0.40, "preprocess": BANNER_PRE},
        ]
        banners = _banners(
            end_screen=final_patterns,
            spectating=[],
            warmup=[],
            plane_infil=[],
            rois=banner_rois,
        )
        meta = {
            "family": "sports",
            "game_label": spec["label"],
            "is_br": False,
            "spectator_freeze": False,
            "summary_required": ["points", "opponent_points"],
            "max_rates": {"points": 15.0, "opponent_points": 15.0},
            "field_ranges": {"points": [0, 500], "opponent_points": [0, 500]},
            "match_patterns": ["final", "final score", "end of game"],
            "notes": f"{spec['label']}: static scorebug OCR for Points/Goals, clock and FINAL banner.",
        }
        _register(
            game_id,
            [
                _row(game_id, "timer", [scorebug], notes=f"{spec['label']} scorebug (scores, clock, FINAL banner)."),
                _profile(game_id, meta, banners),
            ],
        )


_build_pubg()
_build_battlefield()
_build_warzone()
_build_cod_mp()
_build_fortnite()
_build_r6()
_build_tactical()
_build_sports()


def canonical_game_id(game_id: str) -> str:
    return GAME_ALIASES.get(game_id, game_id)


def bundled_template_rows(game_id: str) -> list[dict[str, Any]]:
    """Deep copy of the packaged template rows for a configured game id."""
    key = canonical_game_id(game_id)
    return copy.deepcopy(CATALOG.get(key, []))


def all_bundled_template_rows() -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for game_id in CATALOG:
        rows.extend(copy.deepcopy(CATALOG[game_id]))
    return rows


def bundled_game_ids() -> list[str]:
    return list(CATALOG.keys())


# ---------------------------------------------------------------------------
# Compiled profile
# ---------------------------------------------------------------------------
@dataclass
class VisionProfile:
    """Compiled, code-friendly view of one game's active OCR template rows."""

    game_id: str
    family: str
    game_label: str
    is_br: bool = False
    spectator_freeze: bool = True
    tiebreaker: dict[str, Any] | None = None
    live_regions: list[dict[str, Any]] = field(default_factory=list)
    scoreboard_regions: list[dict[str, Any]] = field(default_factory=list)
    summary_regions: list[dict[str, Any]] = field(default_factory=list)
    scorebug: dict[str, Any] | None = None
    banner_rois: list[dict[str, Any]] = field(default_factory=list)
    banner_patterns: dict[str, list[str]] = field(default_factory=dict)
    max_rates: dict[str, float] = field(default_factory=dict)
    field_ranges: dict[str, list[float]] = field(default_factory=dict)
    summary_required: list[str] = field(default_factory=list)
    row_lock_min_similarity: float = 85.0
    row_tolerance: float = 0.022
    column_tolerance: float = 0.035
    match_patterns: list[str] = field(default_factory=list)
    template_source: str = "bundled"
    bundled_fallback: bool = False


def _as_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            return {}
    return {}


def _as_list(value: Any) -> list[Any]:
    if isinstance(value, list):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            if isinstance(parsed, list):
                return parsed
        except Exception:
            return []
    return []


def is_vision_row(row: dict[str, Any]) -> bool:
    """True when a ``game_ocr_templates`` row belongs to the vision worker."""
    pre = _as_dict(row.get("preprocessing"))
    if isinstance(pre.get("profile"), dict):
        return True
    for region in _as_list(row.get("regions")):
        if isinstance(region, dict) and str(region.get("role", "")).lower() in {
            "live", "scoreboard", "summary", "scorebug",
        }:
            return True
    return False


def compile_profile(
    game_id: str,
    rows: Iterable[dict[str, Any]],
    *,
    source: str = "database",
    fallback_rows: Iterable[dict[str, Any]] | None = None,
) -> VisionProfile:
    """Compile active template rows into a :class:`VisionProfile`.

    DB rows win.  ``fallback_rows`` (the packaged catalog) only fills metadata
    keys the DB rows do not define, so a staff edit of a single scoreboard row
    does not drop the game's banner patterns.
    """
    rows_list = [row for row in rows if isinstance(row, dict)]
    fallback_list = [row for row in (fallback_rows or []) if isinstance(row, dict)]

    def _scan(row_list: list[dict[str, Any]]) -> dict[str, Any]:
        data: dict[str, Any] = {
            "meta": {},
            "banners": {},
            "live": [],
            "scoreboard": [],
            "summary": [],
            "scorebug": None,
            "match_patterns": [],
        }
        for row in row_list:
            pre = _as_dict(row.get("preprocessing"))
            row_is_mapper = isinstance(pre.get("mapper"), dict)
            meta = pre.get("profile")
            if isinstance(meta, dict):
                data["meta"].update(meta)
            banners = pre.get("banners")
            if isinstance(banners, dict):
                data["banners"] = banners
            patterns = row.get("match_patterns") or []
            if isinstance(patterns, list):
                data["match_patterns"].extend(str(p) for p in patterns if str(p).strip())
            for region in _as_list(row.get("regions")):
                if not isinstance(region, dict):
                    continue
                if row_is_mapper and not region.get("mapper"):
                    region = {**region, "mapper": True}
                role = str(region.get("role", "")).lower()
                if role == "live":
                    data["live"].append(region)
                elif role == "scoreboard":
                    data["scoreboard"].append(region)
                elif role == "summary":
                    data["summary"].append(region)
                elif role == "scorebug":
                    data["scorebug"] = region
                elif role == "banners":
                    if isinstance(region.get("patterns"), dict):
                        data["banners"] = {
                            "rois": region.get("rois") or data["banners"].get("rois") or [],
                            "patterns": region["patterns"],
                        }
                # 'gamertag' regions from the pre-match HUD check are ignored here.
        # Owner-drawn AI Game Mapper boxes win over packaged rows for the same
        # scan mode + field (first region wins in the engine's setdefault reads).
        for key in ("live", "scoreboard", "summary"):
            data[key].sort(key=lambda region: 0 if region.get("mapper") else 1)
        return data

    primary = _scan(rows_list)
    fallback = _scan(fallback_list) if fallback_list else {
        "meta": {}, "banners": {}, "live": [], "scoreboard": [], "summary": [],
        "scorebug": None, "match_patterns": [],
    }
    meta = {**fallback["meta"], **primary["meta"]}
    banners = primary["banners"] or fallback["banners"]
    live = primary["live"] or fallback["live"]
    scoreboard = primary["scoreboard"] or fallback["scoreboard"]
    summary = primary["summary"] or fallback["summary"]
    scorebug = primary["scorebug"] or fallback["scorebug"]
    match_patterns = list(dict.fromkeys([*primary["match_patterns"], *fallback["match_patterns"]]))

    max_rates = {**DEFAULT_MAX_RATES, **_as_dict(meta.get("max_rates"))}
    field_ranges = {**DEFAULT_FIELD_RANGES}
    for key, value in _as_dict(meta.get("field_ranges")).items():
        if isinstance(value, (list, tuple)) and len(value) == 2:
            field_ranges[str(key)] = [float(value[0]), float(value[1])]
    tiebreaker = meta.get("tiebreaker") if isinstance(meta.get("tiebreaker"), dict) else None
    summary_required = meta.get("summary_required")
    if not isinstance(summary_required, list):
        summary_required = []
    # When the Owner maps end-of-match / scoreboard boxes in the AI Game Mapper,
    # those mapped fields become the required summary fields for finalization.
    mapper_summary_fields: list[str] = []
    for region in summary:
        if not region.get("mapper") or not region.get("field"):
            continue
        mapped_field = str(region.get("field") or "").strip()
        if mapped_field and mapped_field != "match_end" and mapped_field not in mapper_summary_fields:
            mapper_summary_fields.append(mapped_field)
    if mapper_summary_fields:
        summary_required = mapper_summary_fields
    summary_required = [str(f) for f in summary_required]

    return VisionProfile(
        game_id=game_id,
        family=str(meta.get("family") or "default"),
        game_label=str(meta.get("game_label") or game_id),
        is_br=bool(meta.get("is_br", False)),
        spectator_freeze=bool(meta.get("spectator_freeze", True)),
        tiebreaker=copy.deepcopy(tiebreaker) if tiebreaker else None,
        live_regions=copy.deepcopy(live),
        scoreboard_regions=copy.deepcopy(scoreboard),
        summary_regions=copy.deepcopy(summary),
        scorebug=copy.deepcopy(scorebug) if scorebug else None,
        banner_rois=copy.deepcopy(_as_list(banners.get("rois"))),
        banner_patterns={
            str(key): [str(p) for p in value]
            for key, value in _as_dict(banners.get("patterns")).items()
            if isinstance(value, list)
        },
        max_rates={str(k): float(v) for k, v in max_rates.items()},
        field_ranges=field_ranges,
        summary_required=[str(f) for f in summary_required],
        row_lock_min_similarity=float(meta.get("row_lock_min_similarity", 85.0)),
        row_tolerance=float(meta.get("row_tolerance", 0.022)),
        column_tolerance=float(meta.get("column_tolerance", 0.035)),
        match_patterns=match_patterns,
        template_source=source,
        bundled_fallback=bool(fallback_list),
    )


# ---------------------------------------------------------------------------
# Dynamic loader (Supabase REST repository + loader)
# ---------------------------------------------------------------------------
class TemplateNotFound(LookupError):
    """No DB or packaged vision template exists for the requested game."""


class VisionTemplateRepository(Protocol):
    def fetch_active_rows(self, game_id: str) -> list[dict[str, Any]]:  # pragma: no cover - protocol
        ...


def compile_patterns(patterns: dict[str, list[str]]) -> dict[str, list[re.Pattern[str]]]:
    """Compile banner regex lists once; bad regexes are skipped with a warning."""
    compiled: dict[str, list[re.Pattern[str]]] = {}
    for key, values in patterns.items():
        items: list[re.Pattern[str]] = []
        for raw in values:
            try:
                items.append(re.compile(raw, re.IGNORECASE))
            except re.error as exc:
                logger.warning("Ignoring invalid banner pattern %r (%s): %s", raw, key, exc)
        compiled[key] = items
    return compiled


@dataclass
class LoadedTemplate:
    profile: VisionProfile
    source: str
    rows: list[dict[str, Any]]


class TemplateLoader:
    """Read active OCR template rows from ``game_ocr_templates`` when available.

    ``repository`` is normally :class:`vision_worker.SupabaseVisionRepository`.
    When it is missing, errors, or returns no vision rows (for example a game
    that only has a pre-match ``gamertag`` template), the packaged catalog is
    used and the source is reported as ``bundled`` / ``bundled_fallback``.
    """

    def __init__(
        self,
        repository: VisionTemplateRepository | None = None,
        *,
        bundled_loader: Callable[[str], list[dict[str, Any]]] = bundled_template_rows,
    ) -> None:
        self.repository = repository
        self.bundled_loader = bundled_loader

    def load(self, game_id: str) -> LoadedTemplate:
        canonical = canonical_game_id(game_id)
        candidates = [game_id] if canonical == game_id else [game_id, canonical]
        bundled_rows: list[dict[str, Any]] = []
        for candidate in candidates:
            bundled_rows = self.bundled_loader(candidate)
            if bundled_rows:
                canonical = canonical_game_id(candidate)
                break

        db_rows: list[dict[str, Any]] = []
        db_failed = False
        if self.repository is not None:
            for candidate in dict.fromkeys([game_id, canonical]):
                try:
                    rows = self.repository.fetch_active_rows(candidate) or []
                except Exception as exc:  # DB down / not configured -> packaged fallback
                    logger.warning("game_ocr_templates lookup failed for %s: %s", candidate, exc)
                    db_failed = True
                    rows = []
                vision_rows = [row for row in rows if is_vision_row(row)]
                if vision_rows:
                    db_rows = vision_rows
                    canonical = candidate
                    break

        if db_rows:
            profile = compile_profile(
                canonical, db_rows, source="database", fallback_rows=bundled_rows or None
            )
            return LoadedTemplate(profile, "database", db_rows)

        if bundled_rows:
            source = "bundled_fallback" if db_failed else "bundled"
            profile = compile_profile(canonical, bundled_rows, source=source)
            return LoadedTemplate(profile, source, bundled_rows)

        raise TemplateNotFound(
            f"No active vision OCR template found for game_id={game_id!r}. "
            "Apply migration 20261225000003_ai_vision_templates.sql or configure the game."
        )

    def available_game_ids(self) -> list[str]:
        ids = list(CATALOG.keys())
        if self.repository is not None:
            for extra in GAME_ALIASES:
                if extra not in ids:
                    ids.append(extra)
        return ids
