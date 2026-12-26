#!/usr/bin/env python3
"""Generate supabase/migrations/20261225000003_ai_vision_templates.sql.

The OCR bounding-box catalog lives in ``ai-referee/vision_templates.py``.  This
script turns the bundled catalog into idempotent INSERT statements for
``public.game_ocr_templates``.  Rows are only inserted for games that already
exist in ``public.games_config`` (``where exists`` guard), so a template can
never create, rename or alter a game.

Usage:
    python3 scripts/gen-vision-templates-sql.py
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "ai-referee"))

from vision_templates import all_bundled_template_rows  # noqa: E402

OUT_PATH = ROOT / "supabase" / "migrations" / "20261225000003_ai_vision_templates.sql"


def q(text: str) -> str:
    return "'" + str(text).replace("'", "''") + "'"


def json_literal(value: object) -> str:
    return q(json.dumps(value, separators=(",", ":"), ensure_ascii=False)) + "::jsonb"


def text_array_literal(items: list[str]) -> str:
    if not items:
        return "'{}'::text[]"
    return "array[" + ", ".join(q(item) for item in items) + "]::text[]"


HEADER = """-- ============================================================================
-- VANTA Skill Arena — 20261225000003_ai_vision_templates.sql
-- Part 2 of the AI referee pipeline: seed OCR bounding-box templates for the
-- Module B Vision Worker into public.game_ocr_templates.
--
-- GENERATED FILE — do not edit by hand. Regenerate with:
--   python3 scripts/gen-vision-templates-sql.py
-- Source of truth: ai-referee/vision_templates.py
--
-- Rows map to EXISTING configured games via public.games_config (id). A row is
-- only inserted when the game already exists; no game, format or scoring rule
-- is created or changed. Idempotent: re-running does nothing on conflicts.
--
-- hud_type layout:
--   other      profile metadata + banner ROIs / text patterns
--   kills      live HUD counters (kills, damage, alive, contracts, ...)
--   scoreboard mid-match scoreboard table (row-locked by gamertag)
--   placement  end-of-match summary / placement table (row-locked)
--   timer      sports scorebug (scores, clock, FINAL banner)
-- ============================================================================

insert into public.game_ocr_templates (
  game_id, name, version, hud_type, frame_width, frame_height,
  regions, preprocessing, match_patterns, ocr_engine, is_active, notes
)
select
  v.game_id, v.name, v.version, v.hud_type, v.frame_width, v.frame_height,
  v.regions, v.preprocessing, v.match_patterns, v.ocr_engine, v.is_active, v.notes
from (values
"""

FOOTER = """) as v(
  game_id, name, version, hud_type, frame_width, frame_height,
  regions, preprocessing, match_patterns, ocr_engine, is_active, notes
)
where exists (select 1 from public.games_config g where g.id = v.game_id)
on conflict do nothing;

comment on table public.game_ocr_templates is
  'Versioned per-game OCR templates used by the AI referee HUD / gamertag checks and the Module B vision worker (live HUD, scoreboards, end-of-match summaries, sports scorebugs).';
"""


def main() -> None:
    rows = all_bundled_template_rows()
    lines: list[str] = [HEADER]
    for index, row in enumerate(rows):
        values = ", ".join(
            [
                q(row["game_id"]),
                q(row["name"]),
                str(int(row.get("version", 1))),
                q(row["hud_type"]),
                str(int(row.get("frame_width") or 1920)),
                str(int(row.get("frame_height") or 1080)),
                json_literal(row.get("regions") or []),
                json_literal(row.get("preprocessing") or {}),
                text_array_literal(list(row.get("match_patterns") or [])),
                q(row.get("ocr_engine") or "paddleocr"),
                "true" if row.get("is_active", True) else "false",
                q(row.get("notes") or ""),
            ]
        )
        suffix = "," if index < len(rows) - 1 else ""
        lines.append(f"  ({values}){suffix}\n")
    lines.append(FOOTER)
    OUT_PATH.write_text("".join(lines), encoding="utf-8")
    games = sorted({row["game_id"] for row in rows})
    print(f"Wrote {OUT_PATH.relative_to(ROOT)} — {len(rows)} template rows across {len(games)} games")
    print("Games:", ", ".join(games))


if __name__ == "__main__":
    main()
