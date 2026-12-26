"""Shared internal data models for the AI referee service."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class PlayerJob:
    slot: str  # "player1" | "player2"
    player_id: str
    stream_url: str
    gamertag: str


@dataclass
class WagerJob:
    match_id: str
    game: str
    display_name: str
    player1: PlayerJob
    player2: PlayerJob
    wager_config: dict[str, Any]
    webhook_url: str | None = None
    created_at: float = field(default_factory=time.time)
    pre_match_window_seconds: float | None = None
    contract_type: str | None = None

    def player(self, slot: str) -> PlayerJob:
        if slot == "player1":
            return self.player1
        if slot == "player2":
            return self.player2
        raise KeyError(f"Unknown slot: {slot}")

    def player_id(self, slot: str | None) -> str | None:
        if slot in ("player1", "player2"):
            return self.player(slot).player_id
        return None

    def players(self) -> dict[str, PlayerJob]:
        return {"player1": self.player1, "player2": self.player2}
